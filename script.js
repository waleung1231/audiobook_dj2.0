class AudiobookDJ {
    constructor() {
        this.vinyl = document.getElementById("vinyl");
        this.audioFile = document.getElementById("audioFile");
        this.playBtn = document.getElementById("playBtn");
        this.pauseBtn = document.getElementById("pauseBtn");
        this.resetBtn = document.getElementById("resetBtn");
        this.middleBtn = document.getElementById("middleBtn");
        this.speedDisplay = document.getElementById("speedDisplay");
        this.directionDisplay = document.getElementById("directionDisplay");
        this.timeDisplay = document.getElementById("timeDisplay");
        this.progressFill = document.getElementById("progressFill");

        this.audio = new Audio();
        this.audioContext = null;
        this.mediaElementSource = null;
        this.mainGainNode = null;
        this.reverseGainNode = null;
        this.audioBuffer = null;
        this.reverseSources = new Set();
        this.reverseChunkDuration = 0.45; // base duration (s) for reverse scratch layers
        this.reverseLayerSpacingSec = 0.2; // spacing between scheduled reverse layers
        this.lastReverseLayerCtxTime = 0;
        this.lastReverseTargetTime = null;
        this.isPlaying = false;
        this.isDragging = false;
        this.currentRotation = 0;
        this.lastAngle = 0;
        this.playbackRate = 1;
        this.direction = 1; // 1 = clockwise, -1 = counter-clockwise

        // Rotation handling and thresholds
        this.angleDeadzoneRad = 0.05; // ~2.9° deadzone to avoid jitter
        this.maxPlaybackRate = 5.0; // clamp for CW speed up
        this.cwRatePerRad = 0.15; // slower cumulative rate increase per radian (needs multiple rotations to max)
        this.cwPlaybackRate = 1.0; // accumulative CW rate while dragging
        this.isCWScrub = false; // when true, CW controls time instead of speed
        this.cwScrubEnterVel = 22.0; // rad/s threshold to ENTER CW seek mode (higher = harder)
        this.cwScrubExitVel = 10.0; // rad/s threshold to EXIT CW seek mode
        this.cwScrubExitHoldMs = 300; // must stay below exit vel for this long to exit
        this.cwScrubBelowExitSince = 0; // timestamp when fell below exit vel
        this.cwSeekAngleStepDeg = 45; // degrees per forward seek step (CW fast mode)
        this.cwSeekStepSeconds = 1; // seconds jumped forward per step (CW fast mode)
        this.cwAngleAccumulatorDeg = 0; // accumulates CW rotation for forward seek steps

        // Direction switching hysteresis
        this.directionLock = 0; // 0 = none, 1 = CW, -1 = CCW
        this.switchThresholdDeg = 20; // require ~20° CCW before switching from CW
        this.switchAccumNegDeg = 0; // accumulates CCW while locked CW

        // CCW seek behavior
        this.seekAngleStepDeg = 15; // degrees per backward seek step
        this.seekStepSeconds = 5; // seconds jumped back per step
        this.ccwAngleAccumulatorDeg = 0; // accumulates CCW rotation for stepping

        // Timing used only for basic state tracking
        this.lastDragTime = 0;
        this.dragDuration = 0;
        this.activeTouchId = null; // track active touch for mobile

        this.initEventListeners();
        this.animationLoop();
    }

    initEventListeners() {
        this.audioFile.addEventListener("change", (e) => this.loadAudio(e));
        this.playBtn.addEventListener("click", () => this.play());
        this.pauseBtn.addEventListener("click", () => this.pause());
        this.resetBtn.addEventListener("click", () => this.reset());
        if (this.middleBtn) {
            this.middleBtn.addEventListener("click", () => this.goToMiddle());
        }

        // Turntable interaction
        this.vinyl.addEventListener("mousedown", (e) => this.startDrag(e));
        document.addEventListener("mousemove", (e) => this.drag(e));
        document.addEventListener("mouseup", () => this.stopDrag());

        // Touch support (mobile)
        this.vinyl.addEventListener(
            "touchstart",
            (e) => {
                if (e.touches && e.touches.length) {
                    const t = e.touches[0];
                    this.activeTouchId = t.identifier ?? null;
                    this.startDrag(t);
                }
            },
            { passive: false }
        );
        document.addEventListener(
            "touchmove",
            (e) => {
                if (!this.isDragging) return;
                e.preventDefault();
                let t = null;
                if (this.activeTouchId != null) {
                    for (let i = 0; i < e.touches.length; i++) {
                        if (e.touches[i].identifier === this.activeTouchId) {
                            t = e.touches[i];
                            break;
                        }
                    }
                }
                if (!t && e.touches && e.touches.length) t = e.touches[0];
                if (t) this.drag(t);
            },
            { passive: false }
        );
        document.addEventListener(
            "touchend",
            () => {
                this.activeTouchId = null;
                this.stopDrag();
            },
            { passive: false }
        );
        document.addEventListener(
            "touchcancel",
            () => {
                this.activeTouchId = null;
                this.stopDrag();
            },
            { passive: false }
        );

        // Audio events
        this.audio.addEventListener("timeupdate", () => this.updateDisplay());
        this.audio.addEventListener("loadedmetadata", () =>
            this.updateDisplay()
        );
    }

    ensureAudioGraph() {
        const AudioContextCtor =
            window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) return;

        if (!this.audioContext) {
            this.audioContext = new AudioContextCtor();
        }

        if (this.audioContext && !this.mainGainNode) {
            this.mainGainNode = this.audioContext.createGain();
            this.mainGainNode.connect(this.audioContext.destination);
        }

        if (this.audioContext && !this.reverseGainNode) {
            this.reverseGainNode = this.audioContext.createGain();
            this.reverseGainNode.gain.value = 0.9;
            this.reverseGainNode.connect(this.audioContext.destination);
        }

        if (this.audioContext && !this.mediaElementSource) {
            try {
                this.mediaElementSource =
                    this.audioContext.createMediaElementSource(this.audio);
                if (this.mainGainNode) {
                    this.mediaElementSource.connect(this.mainGainNode);
                } else {
                    this.mediaElementSource.connect(
                        this.audioContext.destination
                    );
                }
            } catch (err) {
                // createMediaElementSource can throw if invoked twice on same element
                if (!this.mediaElementSource) {
                    console.warn("Unable to create media element source", err);
                }
            }
        }
    }

    resumeAudioContext() {
        if (!this.audioContext) return Promise.resolve();
        if (this.audioContext.state === "suspended") {
            return this.audioContext.resume().catch(() => {});
        }
        return Promise.resolve();
    }

    stopReverseLayers() {
        this.reverseSources.forEach((source) => {
            try {
                source.stop();
            } catch (_) {}
            try {
                source.disconnect();
            } catch (_) {}
        });
        this.reverseSources.clear();
        this.lastReverseTargetTime = null;
        this.lastReverseLayerCtxTime = 0;
    }

    scheduleReverseLayer(baseTime, angVel, { force = false } = {}) {
        if (!this.audioBuffer || !this.audioContext) return;

        const nowCtx = this.audioContext.currentTime;
        if (!force) {
            const cooldown = Math.max(0.12, this.reverseLayerSpacingSec);
            if (nowCtx - this.lastReverseLayerCtxTime < cooldown) return;
        }

        const clampedTime = Math.max(
            0,
            Math.min(baseTime, this.audioBuffer.duration)
        );
        if (clampedTime <= 0) return;

        const intensity = Math.min(1, angVel / 26);
        const targetDuration = Math.min(
            this.reverseChunkDuration,
            0.18 + intensity * 0.35
        );
        const actualDuration = Math.min(targetDuration, clampedTime);
        if (actualDuration <= 0.005) return;

        const sampleRate = this.audioBuffer.sampleRate;
        const frameCount = Math.max(
            1,
            Math.floor(actualDuration * sampleRate)
        );
        const chunkBuffer = this.audioContext.createBuffer(
            this.audioBuffer.numberOfChannels,
            frameCount,
            sampleRate
        );

        const startSample = Math.max(
            0,
            Math.floor((clampedTime - actualDuration) * sampleRate)
        );

        for (let channel = 0; channel < chunkBuffer.numberOfChannels; channel++) {
            const sourceData = this.audioBuffer.getChannelData(channel);
            const chunkData = chunkBuffer.getChannelData(channel);
            const fadeSamples = Math.max(1, Math.floor(frameCount * 0.08));
            for (let i = 0; i < frameCount; i++) {
                const srcIndex = Math.min(
                    sourceData.length - 1,
                    startSample + i
                );
                const sample = sourceData[srcIndex];
                const reversedIndex = frameCount - 1 - i;

                let fadeInGain = 1;
                let fadeOutGain = 1;
                if (fadeSamples > 0) {
                    if (reversedIndex < fadeSamples) {
                        fadeInGain = reversedIndex / fadeSamples;
                    }
                    if (reversedIndex >= frameCount - fadeSamples) {
                        fadeOutGain =
                            (frameCount - reversedIndex - 1) / fadeSamples;
                    }
                }

                const layerGain = 0.25 + 0.6 * intensity;
                chunkData[reversedIndex] = sample * fadeInGain * fadeOutGain * layerGain;
            }
        }

        const source = this.audioContext.createBufferSource();
        source.buffer = chunkBuffer;
        if (this.reverseGainNode) {
            source.connect(this.reverseGainNode);
        } else {
            source.connect(this.audioContext.destination);
        }

        source.start();
        source.onended = () => {
            try {
                source.disconnect();
            } catch (_) {}
            this.reverseSources.delete(source);
        };
        this.reverseSources.add(source);
        this.lastReverseLayerCtxTime = nowCtx;
        this.lastReverseTargetTime = clampedTime;
    }

    async loadAudio(event) {
        const file = event.target.files[0];
        if (!file) return;

        this.ensureAudioGraph();
        await this.resumeAudioContext();

        const url = URL.createObjectURL(file);
        this.audio.src = url;
        this.audio.load();
        this.reset();

        if (!this.audioContext) {
            this.audioBuffer = null;
            return;
        }

        try {
            const arrayBuffer = await file.arrayBuffer();
            // slice guards older browsers that expect a detached copy
            const bufferCopy = arrayBuffer.slice(0);
            this.audioBuffer = await this.audioContext.decodeAudioData(
                bufferCopy
            );
        } catch (err) {
            console.error("Failed to decode audio", err);
            this.audioBuffer = null;
        }
    }

    play() {
        if (!this.audio.src || this.isPlaying) return;

        this.ensureAudioGraph();
        this.resumeAudioContext();

        const playPromise = this.audio.play();
        this.isPlaying = true;
        if (!this.isDragging) {
            this.vinyl.classList.add("spinning");
        }
        if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(() => {
                this.isPlaying = false;
            });
        }
    }

    pause() {
        this.audio.pause();
        this.isPlaying = false;
        this.vinyl.classList.remove("spinning");
    }

    reset() {
        this.pause();
        this.stopReverseLayers();
        this.lastReverseLayerCtxTime = 0;
        this.lastReverseTargetTime = null;
        this.audio.currentTime = 0;
        this.currentRotation = 0;
        this.direction = 1;
        this.playbackRate = 1;
        this.ccwAngleAccumulatorDeg = 0;
        this.cwPlaybackRate = 1.0;
        this.directionLock = 0;
        this.switchAccumNegDeg = 0;
        this.isCWScrub = false;
        this.cwAngleAccumulatorDeg = 0;
        this.cwScrubBelowExitSince = 0;
        this.vinyl.style.transform = `rotate(0deg)`;
        this.speedDisplay.textContent = `1.0x`;
        this.directionDisplay.textContent = "Forward";
        this.updateDisplay();
    }

    goToMiddle() {
        if (!this.audio.src || !isFinite(this.audio.duration)) return;
        const middle = this.audio.duration / 2;
        this.audio.currentTime = middle;
        this.stopReverseLayers();
        this.lastReverseTargetTime = middle;
        this.updateDisplay();
    }

    startDrag(e) {
        this.ensureAudioGraph();
        this.resumeAudioContext();
        this.isDragging = true;
        this.vinyl.classList.remove("spinning");

        // Initialize drag state
        this.lastDragTime = Date.now();
        this.dragDuration = 0;
        this.ccwAngleAccumulatorDeg = 0;

        // Reference point: center of the vinyl element
        const rect = this.vinyl.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        this.lastAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX);

        // Ensure audio is playing while dragging (mobile-friendly: called within user gesture)
        if (this.audio.src && !this.isPlaying) {
            // Use class method to keep flags in sync; ignore promise rejection
            try {
                this.play();
            } catch (_) {}
        }
    }

    drag(e) {
        if (!this.isDragging || !this.audio.src) return;

        // Compute current angle relative to center of vinyl
        const rect = this.vinyl.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const angle = Math.atan2(e.clientY - centerY, e.clientX - centerX);

        // Delta angle (handle 0°/360° wrap)
        let deltaAngle = angle - this.lastAngle;
        if (deltaAngle > Math.PI) deltaAngle -= 2 * Math.PI;
        if (deltaAngle < -Math.PI) deltaAngle += 2 * Math.PI;

        // Ignore tiny movements (deadzone) and static drags
        if (Math.abs(deltaAngle) < this.angleDeadzoneRad) {
            this.lastAngle = angle;
            return;
        }

        // Rotate the visual vinyl
        this.currentRotation += deltaAngle * (180 / Math.PI);
        this.vinyl.style.transform = `rotate(${this.currentRotation}deg)`;

        // Determine direction based on deltaAngle sign
        const isCW = deltaAngle > 0;

        // Compute angular velocity (rad/s) to detect very fast spins
        const now = Date.now();
        const dtSec = Math.max(0.0001, (now - this.lastDragTime) / 1000);
        const angVel = Math.abs(deltaAngle) / dtSec; // rad/s

        if (isCW) {
            // Lock to CW and clear CCW switching accumulator
            this.directionLock = 1;
            this.switchAccumNegDeg = 0;

            // Reset CCW accumulator when switching to CW
            this.ccwAngleAccumulatorDeg = 0;

            // Hysteresis around seek vs speed to prevent flapping
            if (this.isCWScrub) {
                if (angVel <= this.cwScrubExitVel) {
                    // Start or continue exit hold timer
                    if (!this.cwScrubBelowExitSince) this.cwScrubBelowExitSince = now;
                    if (now - this.cwScrubBelowExitSince >= this.cwScrubExitHoldMs) {
                        // Exit seek mode only after sustained slow movement
                        this.isCWScrub = false;
                        this.cwAngleAccumulatorDeg = 0;
                        this.cwScrubBelowExitSince = 0;
                    }
                } else {
                    // Still fast; reset exit hold timer
                    this.cwScrubBelowExitSince = 0;
                }
            } else if (angVel >= this.cwScrubEnterVel) {
                // Enter seek mode at high angular velocity
                this.isCWScrub = true;
                this.cwAngleAccumulatorDeg = 0; // start fresh steps
                this.cwScrubBelowExitSince = 0;
            }

            if (this.isCWScrub) {
                // Fast CW: seek forward instead of adjusting speed
                this.cwAngleAccumulatorDeg += Math.abs(deltaAngle) * (180 / Math.PI);
                this.playbackRate = 1.0;
                this.audio.playbackRate = 1.0;
                this.directionDisplay.textContent = "Clockwise (Seek)";
                this.speedDisplay.textContent = `1.0x`;

                if (this.cwAngleAccumulatorDeg >= this.cwSeekAngleStepDeg) {
                    const steps = Math.floor(this.cwAngleAccumulatorDeg / this.cwSeekAngleStepDeg);
                    const secondsFwd = steps * this.cwSeekStepSeconds;
                    this.audio.currentTime = Math.min(this.audio.duration || Infinity, this.audio.currentTime + secondsFwd);
                    this.cwAngleAccumulatorDeg -= steps * this.cwSeekAngleStepDeg;
                }
            } else {
                // Normal CW: adjust speed cumulatively
                this.cwPlaybackRate = Math.min(
                    this.maxPlaybackRate,
                    this.cwPlaybackRate + Math.abs(deltaAngle) * this.cwRatePerRad
                );
                this.playbackRate = this.cwPlaybackRate;
                this.audio.playbackRate = this.playbackRate;
                this.directionDisplay.textContent = "Clockwise (Speed)";
                this.speedDisplay.textContent = `${this.playbackRate.toFixed(1)}x`;
            }
        } else {
            // If currently locked CW and minor CCW jitter happens, require threshold to switch
            if (this.directionLock === 1 && this.cwPlaybackRate > 1.0) {
                this.switchAccumNegDeg +=
                    Math.abs(deltaAngle) * (180 / Math.PI);
                if (this.switchAccumNegDeg < this.switchThresholdDeg) {
                    // Ignore small CCW movement; keep current CW speed
                    this.lastDragTime = now;
                    this.lastAngle = angle;
                    return;
                }
                // Passed threshold: switch to CCW mode and reset CW speed
                this.directionLock = -1;
                this.cwPlaybackRate = 1.0;
                this.isCWScrub = false;
                this.cwAngleAccumulatorDeg = 0;
                this.cwScrubBelowExitSince = 0;
            }

            // Counter-clockwise: jump backward in timeline (no reverse playback)
            // Always keep playback at 1x while seeking
            this.audio.playbackRate = 1.0;
            this.playbackRate = 1.0;
            this.speedDisplay.textContent = `1.0x`;
            this.directionDisplay.textContent = "Counter-Clockwise (Seek)";

            // Accumulate CCW rotation and seek back in steps
            this.ccwAngleAccumulatorDeg +=
                Math.abs(deltaAngle) * (180 / Math.PI);
            const stepDegrees = this.seekAngleStepDeg;
            if (this.ccwAngleAccumulatorDeg >= stepDegrees) {
                const steps = Math.floor(this.ccwAngleAccumulatorDeg / stepDegrees);
                for (let i = 0; i < steps; i++) {
                    const targetTime = Math.max(
                        0,
                        (this.audio.currentTime || 0) - this.seekStepSeconds
                    );
                    this.audio.currentTime = targetTime;
                    this.scheduleReverseLayer(targetTime, angVel, {
                        force: true,
                    });
                }
                this.ccwAngleAccumulatorDeg -= steps * stepDegrees;
                if (steps > 0) {
                    this.updateDisplay();
                }
            }
        }

        // Track time for threshold calculations
        this.lastDragTime = now;
        this.lastAngle = angle;
    }

    stopDrag() {
        this.isDragging = false;
        this.dragDuration = 0;
        this.ccwAngleAccumulatorDeg = 0;
        this.stopReverseLayers();
        // Reset speed back to 1x when user stops dragging
        this.playbackRate = 1.0;
        this.audio.playbackRate = 1.0;
        this.speedDisplay.textContent = `1.0x`;
        this.directionDisplay.textContent = "Forward";
        if (this.isPlaying) {
            this.vinyl.classList.add("spinning");
        }
        // Clear CW accumulators and locks
        this.cwPlaybackRate = 1.0;
        this.directionLock = 0;
        this.switchAccumNegDeg = 0;
        this.isCWScrub = false;
        this.cwAngleAccumulatorDeg = 0;
    }

    updatePlayback() {
        if (!this.audio.src) return;
        // When not dragging, normalize to 1x with no time-based controls
        if (!this.isDragging) {
            if (this.audio.playbackRate !== 1.0) {
                this.audio.playbackRate = 1.0;
                this.playbackRate = 1.0;
                this.speedDisplay.textContent = `1.0x`;
                this.directionDisplay.textContent = "Forward";
            }
        }
    }

    updateDisplay() {
        if (!this.audio.src) return;

        const current = this.audio.currentTime;
        const duration = this.audio.duration || 0;

        const formatTime = (time) => {
            const minutes = Math.floor(time / 60);
            const seconds = Math.floor(time % 60);
            return `${minutes}:${seconds.toString().padStart(2, "0")}`;
        };

        this.timeDisplay.textContent = `${formatTime(current)} / ${formatTime(
            duration
        )}`;
        const progress = duration > 0 ? (current / duration) * 100 : 0;
        this.progressFill.style.width = `${progress}%`;
    }

    animationLoop() {
        // Keep playback normalized when idle; no momentum/time-based controls
        if (!this.isDragging) {
            this.updatePlayback();
        }
        requestAnimationFrame(() => this.animationLoop());
    }
}

// Initialize the DJ turntable
const dj = new AudiobookDJ();
