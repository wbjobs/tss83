class WhiteNoisePlayer {
    constructor() {
        this.audioContext = null;
        this.masterGain = null;
        this.fadeGain = null;
        this.noiseNode = null;
        this.filterNode = null;
        this.isPlaying = false;
        this.volume = 0.7;
        this.progress = 0;
        this.startTime = 0;
        this.audioType = 'rain';
        this.progressInterval = null;
        this.noiseBuffer = null;
        this.filterFrequency = 1000;
    }

    async init() {
        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        this.masterGain = this.audioContext.createGain();
        this.fadeGain = this.audioContext.createGain();
        this.fadeGain.gain.value = 0;
        this.masterGain.gain.value = this.volume;
        this.masterGain.connect(this.audioContext.destination);
        this.fadeGain.connect(this.masterGain);
        this.generateNoiseBuffer();
    }

    generateNoiseBuffer() {
        const bufferSize = 2 * this.audioContext.sampleRate;
        this.noiseBuffer = this.audioContext.createBuffer(1, bufferSize, this.audioContext.sampleRate);
        const output = this.noiseBuffer.getChannelData(0);
        
        for (let i = 0; i < bufferSize; i++) {
            output[i] = Math.random() * 2 - 1;
        }
    }

    createNoiseNode() {
        if (!this.noiseBuffer) {
            this.generateNoiseBuffer();
        }
        
        const noiseSource = this.audioContext.createBufferSource();
        noiseSource.buffer = this.noiseBuffer;
        noiseSource.loop = true;
        
        this.filterNode = this.audioContext.createBiquadFilter();
        
        switch (this.audioType) {
            case 'rain':
                this.filterNode.type = 'lowpass';
                this.filterFrequency = 1500;
                this.filterNode.Q.value = 0.5;
                break;
            case 'forest':
                this.filterNode.type = 'bandpass';
                this.filterFrequency = 800;
                this.filterNode.Q.value = 0.3;
                break;
            case 'ocean':
                this.filterNode.type = 'lowpass';
                this.filterFrequency = 400;
                this.filterNode.Q.value = 0.2;
                break;
            case 'fire':
                this.filterNode.type = 'bandpass';
                this.filterFrequency = 600;
                this.filterNode.Q.value = 0.8;
                break;
            case 'wind':
                this.filterNode.type = 'lowpass';
                this.filterFrequency = 2000;
                this.filterNode.Q.value = 0.4;
                break;
            default:
                this.filterNode.type = 'lowpass';
                this.filterFrequency = 1000;
                this.filterNode.Q.value = 0.5;
        }
        
        this.filterNode.frequency.value = this.filterFrequency;
        
        noiseSource.connect(this.filterNode);
        this.filterNode.connect(this.fadeGain);
        
        return noiseSource;
    }

    async play(startProgress = 0, fadeDuration = 0) {
        if (this.audioContext.state === 'suspended') {
            await this.audioContext.resume();
        }
        
        if (this.isPlaying) {
            this.stopImmediate();
        }
        
        this.noiseNode = this.createNoiseNode();
        this.progress = startProgress;
        this.startTime = this.audioContext.currentTime - startProgress;
        
        this.noiseNode.start(0, startProgress % this.noiseBuffer.duration);
        this.isPlaying = true;
        
        if (fadeDuration > 0) {
            this.fadeIn(fadeDuration);
        } else {
            this.fadeGain.gain.setValueAtTime(1, this.audioContext.currentTime);
        }
        
        this.startProgressTracking();
        
        return true;
    }

    fadeIn(duration) {
        const now = this.audioContext.currentTime;
        this.fadeGain.gain.setValueAtTime(0, now);
        this.fadeGain.gain.linearRampToValueAtTime(1, now + duration);
    }

    fadeOut(duration) {
        return new Promise((resolve) => {
            if (!this.isPlaying) {
                resolve();
                return;
            }
            
            const now = this.audioContext.currentTime;
            const currentGain = this.fadeGain.gain.value;
            this.fadeGain.gain.setValueAtTime(currentGain, now);
            this.fadeGain.gain.linearRampToValueAtTime(0, now + duration);
            
            setTimeout(() => {
                if (this.isPlaying) {
                    this.stopImmediate();
                }
                resolve();
            }, duration * 1000);
        });
    }

    stop() {
        return this.fadeOut(0.3);
    }

    stopImmediate() {
        if (this.noiseNode) {
            try {
                this.noiseNode.stop();
                this.noiseNode.disconnect();
            } catch (e) {}
            this.noiseNode = null;
        }
        this.isPlaying = false;
        this.stopProgressTracking();
        this.fadeGain.gain.setValueAtTime(0, this.audioContext.currentTime);
    }

    startProgressTracking() {
        this.stopProgressTracking();
        this.progressInterval = setInterval(() => {
            if (this.isPlaying && this.audioContext) {
                this.progress = this.audioContext.currentTime - this.startTime;
            }
        }, 100);
    }

    stopProgressTracking() {
        if (this.progressInterval) {
            clearInterval(this.progressInterval);
            this.progressInterval = null;
        }
    }

    getProgress() {
        if (this.isPlaying && this.audioContext) {
            this.progress = this.audioContext.currentTime - this.startTime;
        }
        return this.progress;
    }

    setVolume(vol) {
        this.volume = Math.max(0, Math.min(1, vol));
        if (this.masterGain) {
            this.masterGain.gain.setValueAtTime(this.volume, this.audioContext.currentTime);
        }
    }

    getVolume() {
        return this.volume;
    }

    setAudioType(type) {
        this.audioType = type;
        if (this.isPlaying) {
            const currentProgress = this.getProgress();
            this.stopImmediate();
            this.play(currentProgress, 0.1);
        }
    }

    getAudioType() {
        return this.audioType;
    }

    isPlayingState() {
        return this.isPlaying;
    }

    async relayOut(duration) {
        await this.fadeOut(duration);
    }

    async relayIn(audioType, progress, duration) {
        this.audioType = audioType;
        await this.play(progress, duration);
    }

    destroy() {
        this.stopProgressTracking();
        this.stopImmediate();
        if (this.audioContext) {
            this.audioContext.close();
            this.audioContext = null;
        }
    }
}
