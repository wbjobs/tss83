const API_BASE = window.location.origin;
const WS_BASE = window.location.protocol.replace('http', 'ws') + '//' + window.location.host;

const AUDIO_NAMES = {
    rain: '白噪音 - 雨声',
    forest: '白噪音 - 森林',
    ocean: '白噪音 - 海浪',
    fire: '白噪音 - 壁炉',
    wind: '白噪音 - 风声'
};

class AudioRelayAuth {
    constructor() {
        this.token = localStorage.getItem('audio_relay_token');
        this.username = localStorage.getItem('audio_relay_username');
    }

    initLogin() {
        const form = document.getElementById('loginForm');
        const errorMsg = document.getElementById('errorMessage');

        if (this.token) {
            window.location.href = '/player';
            return;
        }

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            errorMsg.style.display = 'none';

            const username = document.getElementById('username').value.trim();
            const password = document.getElementById('password').value;

            if (!username || !password) {
                this.showError('请输入用户名和密码');
                return;
            }

            try {
                const response = await fetch(`${API_BASE}/api/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, password })
                });

                const data = await response.json();

                if (response.ok) {
                    localStorage.setItem('audio_relay_token', data.token);
                    localStorage.setItem('audio_relay_username', data.username);
                    window.location.href = '/player';
                } else {
                    this.showError(data.detail || '登录失败');
                }
            } catch (err) {
                this.showError('网络错误，请稍后重试');
            }
        });
    }

    showError(message) {
        const errorMsg = document.getElementById('errorMessage');
        errorMsg.textContent = message;
        errorMsg.style.display = 'block';
    }

    logout() {
        localStorage.removeItem('audio_relay_token');
        localStorage.removeItem('audio_relay_username');
        window.location.href = '/';
    }

    isAuthenticated() {
        return !!this.token;
    }
}

class AudioRelayPlayer {
    constructor() {
        this.auth = new AudioRelayAuth();
        this.player = new WhiteNoisePlayer();
        this.ws = null;
        this.deviceId = null;
        this.userId = null;
        this.maxDevices = 3;
        this.isRelaying = false;
        this.heartbeatInterval = null;
        this.stateUpdateInterval = null;
        this.relaySafetyTimeout = null;
        this.syncDebounceTimer = null;
        this.progressHintTimer = null;
        this.isDraggingProgress = false;
        this.currentState = {
            audio_url: '',
            progress: 0,
            is_playing: false,
            device_id: ''
        };
        this.rtt = 0.05;
        this.rttSamples = [];
        this.relayRequestSendTime = 0;
        this.pendingRelayRequest = false;
        this.lastServerClockOffset = 0;
        this.volumeUploadTimer = null;
    }

    async init() {
        if (!this.auth.isAuthenticated()) {
            window.location.href = '/';
            return;
        }

        this.userId = this.auth.username;

        try {
            await this.player.init();
        } catch (e) {
            console.error('Failed to initialize audio player:', e);
            alert('无法初始化音频播放器，请确保浏览器支持 Web Audio API');
            return;
        }

        this.setupUI();
        this.connectWebSocket();
        this.loadInitialState();
    }

    setupUI() {
        document.getElementById('usernameDisplay').textContent = this.auth.username;
        document.getElementById('userAvatar').textContent = this.auth.username.charAt(0).toUpperCase();

        document.getElementById('logoutBtn').addEventListener('click', () => {
            this.cleanup();
            this.auth.logout();
        });

        document.getElementById('playBtn').addEventListener('click', () => this.togglePlay());
        document.getElementById('stopBtn').addEventListener('click', () => this.stopAudio());

        document.getElementById('volumeSlider').addEventListener('input', (e) => {
            const vol = parseFloat(e.target.value);
            this.player.setVolume(vol);
            document.getElementById('volumeValue').textContent = Math.round(vol * 100) + '%';
            this.debouncedSaveVolumePref(vol);
        });

        document.getElementById('audioSelect').addEventListener('change', (e) => {
            const audioType = e.target.value;
            this.player.setAudioType(audioType);
            this.updateTrackTitle(audioType);
            this.sendStateUpdate();
        });

        document.getElementById('relayBtn').addEventListener('click', () => this.initiateRelay());

        this.setupProgressSlider();

        this.updateTrackTitle(this.player.getAudioType());
    }

    setupProgressSlider() {
        const slider = document.getElementById('progressSlider');
        slider.disabled = false;

        slider.addEventListener('mousedown', () => {
            this.isDraggingProgress = true;
            slider.classList.add('dragging');
        });

        slider.addEventListener('touchstart', () => {
            this.isDraggingProgress = true;
            slider.classList.add('dragging');
        });

        slider.addEventListener('mouseup', (e) => {
            if (!this.isDraggingProgress) return;
            this.isDraggingProgress = false;
            slider.classList.remove('dragging');
            this.handleSeekComplete(parseFloat(e.target.value), true);
        });

        slider.addEventListener('touchend', (e) => {
            if (!this.isDraggingProgress) return;
            this.isDraggingProgress = false;
            slider.classList.remove('dragging');
            const val = parseFloat(slider.value);
            this.handleSeekComplete(val, true);
        });

        slider.addEventListener('input', (e) => {
            const val = parseFloat(e.target.value);
            this.updateProgressDisplay(val);
            if (this.isDraggingProgress) {
                this.player.seek(val, true);
            }
        });

        slider.addEventListener('change', (e) => {
            if (!this.isDraggingProgress) {
                this.handleSeekComplete(parseFloat(e.target.value), true);
            }
        });
    }

    handleSeekComplete(progress, isLocal) {
        this.player.seek(progress, true);
        this.currentState.progress = progress;
        this.updateProgressDisplay(progress);

        if (isLocal) {
            this.showSyncHint('正在同步到所有设备...', false);
            this.sendSyncProgress(progress);
        } else {
            this.showSyncHint('已接收远程同步', true);
        }
    }

    updateProgressDisplay(progress) {
        const minutes = Math.floor(progress / 60);
        const seconds = Math.floor(progress % 60);
        const timeStr = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
        document.getElementById('trackProgress').textContent = timeStr;

        const slider = document.getElementById('progressSlider');
        if (!this.isDraggingProgress) {
            slider.value = String(Math.min(progress, 600));
        }

        const maxSec = 600;
        const maxMin = Math.floor(maxSec / 60);
        const maxS = maxSec % 60;
        document.getElementById('progressEndMarker').textContent = `${maxMin}:${String(maxS).padStart(2, '0')}`;
    }

    showSyncHint(text, isRemote) {
        const hint = document.getElementById('progressSyncHint');
        const hintText = document.getElementById('progressSyncHintText');
        
        if (this.progressHintTimer) {
            clearTimeout(this.progressHintTimer);
        }

        hintText.textContent = text;
        hint.classList.remove('remote-sync');
        if (isRemote) {
            hint.classList.add('remote-sync');
        }
        
        hint.style.animation = 'none';
        hint.offsetHeight;
        hint.style.animation = '';
        hint.style.display = 'flex';

        this.progressHintTimer = setTimeout(() => {
            hint.style.display = 'none';
            this.progressHintTimer = null;
        }, 2000);
    }

    debouncedSaveVolumePref(volume) {
        if (this.volumeUploadTimer) {
            clearTimeout(this.volumeUploadTimer);
        }
        this.volumeUploadTimer = setTimeout(() => {
            this.saveDeviceVolumePref(volume);
        }, 300);
    }

    saveDeviceVolumePref(volume) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.deviceId) return;
        this.ws.send(JSON.stringify({
            type: 'volume_update',
            data: {
                device_id: this.deviceId,
                volume: volume
            }
        }));
    }

    sendSyncProgress(progress) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(JSON.stringify({
            type: 'sync_progress',
            data: {
                audio_url: this.player.getAudioType(),
                progress: progress,
                is_playing: this.player.isPlayingState()
            }
        }));
    }

    updateTrackTitle(audioType) {
        document.getElementById('trackTitle').textContent = AUDIO_NAMES[audioType] || '白噪音';
        document.getElementById('audioSelect').value = audioType;
    }

    connectWebSocket() {
        const wsUrl = `${WS_BASE}/ws/${this.auth.token}`;
        this.ws = new WebSocket(wsUrl);

        this.ws.onopen = () => {
            this.updateConnectionStatus('connected', '已连接');
            this.startHeartbeat();
            if (this.isRelaying) {
                setTimeout(() => this.recoverFromInterruptedRelay(), 500);
            }
        };

        this.ws.onmessage = (event) => {
            try {
                const message = JSON.parse(event.data);
                this.handleWebSocketMessage(message);
            } catch (e) {
                console.error('Failed to parse WebSocket message:', e);
            }
        };

        this.ws.onclose = () => {
            this.updateConnectionStatus('error', '连接断开');
            this.stopHeartbeat();
            setTimeout(() => this.connectWebSocket(), 3000);
        };

        this.ws.onerror = (error) => {
            console.error('WebSocket error:', error);
            this.updateConnectionStatus('error', '连接错误');
        };
    }

    handleWebSocketMessage(message) {
        const { type, data } = message;

        switch (type) {
            case 'connected':
                this.deviceId = data.device_id;
                this.userId = data.user_id;
                this.maxDevices = data.max_devices || 3;
                document.getElementById('deviceIdDisplay').textContent = '设备: ' + this.deviceId.substring(0, 8);
                this.loadDeviceVolumePref();
                break;

            case 'pong':
                this.handlePong(data);
                break;

            case 'state_update':
                this.handleStateUpdate(data);
                break;

            case 'sync_progress':
                this.handleSyncProgress(data);
                break;

            case 'device_list':
                this.handleDeviceList(data);
                break;

            case 'relay':
                this.handleRelayCommand(data);
                break;

            case 'error':
                console.error('WebSocket error:', data.message);
                if (data.message === 'Invalid token') {
                    this.auth.logout();
                } else if (data.message.includes('Maximum')) {
                    alert('设备数已达上限（最多 ' + this.maxDevices + ' 台），请先断开其他设备');
                }
                break;
        }
    }

    async loadDeviceVolumePref() {
        if (!this.deviceId) return;
        try {
            const response = await fetch(`${API_BASE}/api/device/volume/${this.userId}/${this.deviceId}`);
            if (response.ok) {
                const data = await response.json();
                const savedVol = data.volume;
                if (savedVol !== undefined && savedVol !== null) {
                    this.player.setVolume(savedVol);
                    document.getElementById('volumeSlider').value = String(savedVol);
                    document.getElementById('volumeValue').textContent = Math.round(savedVol * 100) + '%';
                }
            }
        } catch (e) {
            console.error('Failed to load volume pref:', e);
        }
    }

    async loadInitialState() {
        try {
            const response = await fetch(`${API_BASE}/api/audio/state/${this.userId}`);
            if (response.ok) {
                const state = await response.json();
                this.currentState = state;
                if (state.audio_url) {
                    this.updateTrackTitle(state.audio_url);
                    this.player.setAudioType(state.audio_url);
                }
                this.updateProgressDisplay(state.progress || 0);
            }
        } catch (e) {
            console.error('Failed to load initial state:', e);
        }
    }

    async togglePlay() {
        if (this.isRelaying) return;

        if (this.player.isPlayingState()) {
            await this.player.stop();
            this.updatePlayUI(false);
        } else {
            await this.player.play(this.currentState.progress || 0);
            this.updatePlayUI(true);
        }
        this.sendStateUpdate();
    }

    async stopAudio() {
        if (this.isRelaying) return;
        await this.player.stop();
        this.updatePlayUI(false);
        this.currentState.progress = this.player.getProgress();
        this.updateProgressDisplay(this.currentState.progress);
        this.sendStateUpdate();
    }

    updatePlayUI(isPlaying) {
        const playBtn = document.getElementById('playBtn');
        const playBtnText = document.getElementById('playBtnText');
        const playIcon = document.getElementById('playIcon');
        const statusText = document.getElementById('statusText');
        const playStatus = document.getElementById('playStatus');
        const visualizer = document.getElementById('visualizer');

        if (isPlaying) {
            playBtn.classList.add('playing');
            playBtnText.textContent = '暂停';
            playIcon.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
            statusText.textContent = '播放中';
            playStatus.classList.add('playing');
            visualizer.classList.add('playing');
        } else {
            playBtn.classList.remove('playing');
            playBtnText.textContent = '播放';
            playIcon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"/>';
            statusText.textContent = '已暂停';
            playStatus.classList.remove('playing');
            visualizer.classList.remove('playing');
        }
    }

    updateProgressUI() {
        if (this.isDraggingProgress) return;
        const progress = this.player.getProgress();
        this.updateProgressDisplay(progress);
    }

    sendStateUpdate() {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

        const state = {
            user_id: this.userId,
            audio_url: this.player.getAudioType(),
            progress: this.player.getProgress(),
            is_playing: this.player.isPlayingState(),
            device_id: this.deviceId,
            timestamp: Date.now() / 1000
        };

        this.currentState = state;

        this.ws.send(JSON.stringify({
            type: 'state_update',
            data: state
        }));
    }

    handleStateUpdate(data) {
        if (data.device_id === this.deviceId) return;

        this.currentState = data;

        if (data.audio_url && data.audio_url !== this.player.getAudioType()) {
            this.updateTrackTitle(data.audio_url);
            this.player.setAudioType(data.audio_url);
        }

        if (data.is_playing !== this.player.isPlayingState()) {
            if (data.is_playing) {
                this.player.play(data.progress, 0.1);
                this.updatePlayUI(true);
            } else {
                this.player.stop();
                this.updatePlayUI(false);
                this.updateProgressDisplay(data.progress);
            }
        }
    }

    handleSyncProgress(data) {
        const { from_device_id, audio_url, progress, is_playing, timestamp } = data;

        if (from_device_id === this.deviceId) return;

        this.currentState = {
            ...this.currentState,
            audio_url,
            progress,
            is_playing,
            device_id: from_device_id
        };

        if (audio_url && audio_url !== this.player.getAudioType()) {
            this.updateTrackTitle(audio_url);
            this.player.setAudioType(audio_url);
        }

        const now = Date.now() / 1000;
        const oneWay = this.rtt / 2;
        const adjusted = progress + Math.max(0, (now - timestamp) + oneWay);

        if (is_playing) {
            if (!this.player.isPlayingState()) {
                this.player.play(adjusted, 0.15);
                this.updatePlayUI(true);
            } else {
                this.player.seek(adjusted, true);
            }
        } else {
            if (this.player.isPlayingState()) {
                this.player.stop();
                this.updatePlayUI(false);
            }
            this.player.seek(adjusted, true);
        }

        this.updateProgressDisplay(adjusted);
        this.handleSeekComplete(adjusted, false);
    }

    handleDeviceList(data) {
        const devices = data.devices || [];
        const container = document.getElementById('devicesList');
        const section = document.getElementById('otherDevices');
        const countSpan = document.getElementById('deviceCount');

        countSpan.textContent = devices.length;

        if (devices.length <= 1) {
            section.style.display = 'none';
            return;
        }

        section.style.display = 'block';
        container.innerHTML = '';

        devices.forEach(dev => {
            const chip = document.createElement('div');
            chip.className = 'device-chip' + (dev.device_id === this.deviceId ? ' current-device' : '');
            
            const idSpan = document.createElement('div');
            idSpan.className = 'chip-device-id';
            idSpan.textContent = dev.device_id.substring(0, 8);
            chip.appendChild(idSpan);

            const volRow = document.createElement('div');
            volRow.className = 'chip-volume';
            
            const volPercent = (dev.volume !== undefined && dev.volume !== null)
                ? Math.round(dev.volume * 100)
                : '?';
            
            const volBar = document.createElement('div');
            volBar.className = 'chip-volume-bar';
            const volFill = document.createElement('div');
            volFill.className = 'chip-volume-fill';
            volFill.style.width = (dev.volume !== undefined && dev.volume !== null)
                ? (dev.volume * 100) + '%'
                : '0%';
            volBar.appendChild(volFill);
            
            const volText = document.createElement('span');
            volText.textContent = volPercent + '%';
            
            volRow.appendChild(volBar);
            volRow.appendChild(volText);
            chip.appendChild(volRow);

            container.appendChild(chip);
        });
    }

    async initiateRelay() {
        if (this.isRelaying) return;
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            alert('WebSocket 未连接，请稍后重试');
            return;
        }

        this.isRelaying = true;
        this.pendingRelayRequest = true;
        this.relayRequestSendTime = Date.now() / 1000;
        document.getElementById('relayBtn').disabled = true;
        document.getElementById('relayStatusText').textContent = '正在发送接力请求...';
        this.showRelayOverlay('正在接力...');

        const defaultFadeDuration = 3.0;
        const safetyTimeout = (defaultFadeDuration + 5.0) * 1000;
        if (this.relaySafetyTimeout) {
            clearTimeout(this.relaySafetyTimeout);
        }
        this.relaySafetyTimeout = setTimeout(() => {
            this.handleRelayTimeout();
        }, safetyTimeout);

        try {
            this.ws.send(JSON.stringify({
                type: 'relay_request',
                data: {
                    from_device_id: this.currentState.device_id || this.deviceId,
                    to_device_id: this.deviceId,
                    user_id: this.userId
                }
            }));
        } catch (e) {
            console.error('Failed to send relay request:', e);
            this.clearRelayState(false);
            document.getElementById('relayStatusText').textContent = '接力失败，请重试';
            this.hideRelayOverlay();
        }
    }

    async handleRelayCommand(command) {
        const { from_device_id, to_device_id, audio_url, progress, fade_duration, timestamp } = command;

        const isSource = from_device_id === this.deviceId;
        const isTarget = to_device_id === this.deviceId;

        if (!isSource && !isTarget) return;

        this.pendingRelayRequest = false;

        const now = Date.now() / 1000;
        const oneWayDelay = this.relayRequestSendTime > 0 
            ? Math.max(0, (now - this.relayRequestSendTime) / 2)
            : this.rtt / 2;
        const totalCompensation = oneWayDelay;
        const adjustedProgress = progress + totalCompensation;

        if (isSource) {
            document.getElementById('relayStatusText').textContent = '正在淡出，将切换到其他设备...';
            try {
                await this.player.relayOut(fade_duration);
            } catch (e) {
                console.error('Fade out error:', e);
            }
            this.updatePlayUI(false);
            this.currentState.is_playing = false;
            this.currentState.progress = adjustedProgress;
            this.updateProgressDisplay(adjustedProgress);
            document.getElementById('relayStatusText').textContent = '已切换到其他设备';
            if (isSource && !isTarget) {
                setTimeout(() => {
                    this.clearRelayState(true);
                }, 2000);
            }
        }

        if (isTarget) {
            document.getElementById('relayStatusText').textContent = '正在淡入，接管播放...';
            this.updateTrackTitle(audio_url);
            try {
                await this.player.relayIn(audio_url, adjustedProgress, fade_duration);
            } catch (e) {
                console.error('Fade in error:', e);
                this.player.ensureFadeComplete();
            }
            this.updatePlayUI(true);
            this.currentState.is_playing = true;
            this.currentState.audio_url = audio_url;
            this.currentState.device_id = this.deviceId;
            this.currentState.progress = adjustedProgress;
            this.updateProgressDisplay(adjustedProgress);
            document.getElementById('relayStatusText').textContent = '接力成功！';
            this.hideRelayOverlay();
            
            setTimeout(() => {
                this.clearRelayState(true);
                this.player.ensureFadeComplete();
            }, 2000);
        }

        this.sendStateUpdate();
    }

    handleRelayTimeout() {
        console.warn('Relay operation timed out, recovering...');
        if (this.player.isPlayingState()) {
            this.player.ensureFadeComplete();
            this.updatePlayUI(true);
        }
        this.clearRelayState(false);
        document.getElementById('relayStatusText').textContent = '接力超时，已恢复';
        this.hideRelayOverlay();
    }

    recoverFromInterruptedRelay() {
        if (!this.isRelaying) return;
        console.log('Recovering from interrupted relay...');
        if (this.player.isPlayingState()) {
            this.player.ensureFadeComplete();
            this.updatePlayUI(true);
        }
        this.clearRelayState(false);
        document.getElementById('relayStatusText').textContent = '已从异常中恢复';
        this.hideRelayOverlay();
        setTimeout(() => {
            document.getElementById('relayStatusText').textContent = '准备就绪';
        }, 2000);
    }

    clearRelayState(success) {
        this.isRelaying = false;
        this.pendingRelayRequest = false;
        this.relayRequestSendTime = 0;
        document.getElementById('relayBtn').disabled = false;
        if (this.relaySafetyTimeout) {
            clearTimeout(this.relaySafetyTimeout);
            this.relaySafetyTimeout = null;
        }
        if (success) {
            document.getElementById('relayStatusText').textContent = '准备就绪';
        }
    }

    showRelayOverlay(text) {
        document.getElementById('relayOverlayText').textContent = text;
        document.getElementById('relayOverlay').style.display = 'flex';
    }

    hideRelayOverlay() {
        document.getElementById('relayOverlay').style.display = 'none';
    }

    updateConnectionStatus(status, text) {
        const indicator = document.getElementById('connIndicator');
        const statusText = document.getElementById('connStatus');

        indicator.className = 'conn-indicator ' + status;
        statusText.textContent = text;
    }

    startHeartbeat() {
        this.stopHeartbeat();
        this.heartbeatInterval = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({
                    type: 'ping',
                    data: { timestamp: Date.now() / 1000 }
                }));
            }
        }, 10000);

        this.stateUpdateInterval = setInterval(() => {
            if (this.player.isPlayingState()) {
                this.updateProgressUI();
                this.sendStateUpdate();
            } else {
                this.updateProgressUI();
            }
        }, 1000);

        setTimeout(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({
                    type: 'ping',
                    data: { timestamp: Date.now() / 1000 }
                }));
            }
        }, 500);
    }

    handlePong(data) {
        const clientTimestamp = data.client_timestamp;
        const serverTimestamp = data.server_timestamp;
        const recvTime = Date.now() / 1000;

        if (clientTimestamp > 0) {
            const rtt = recvTime - clientTimestamp;
            this.rttSamples.push(rtt);
            if (this.rttSamples.length > 10) {
                this.rttSamples.shift();
            }
            const sorted = [...this.rttSamples].sort((a, b) => a - b);
            this.rtt = sorted[Math.floor(sorted.length / 2)];
            const oneWay = this.rtt / 2;
            this.lastServerClockOffset = (serverTimestamp + oneWay) - recvTime;
        }
    }

    stopHeartbeat() {
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        if (this.stateUpdateInterval) {
            clearInterval(this.stateUpdateInterval);
            this.stateUpdateInterval = null;
        }
    }

    cleanup() {
        this.stopHeartbeat();
        if (this.relaySafetyTimeout) {
            clearTimeout(this.relaySafetyTimeout);
            this.relaySafetyTimeout = null;
        }
        if (this.volumeUploadTimer) {
            clearTimeout(this.volumeUploadTimer);
            this.volumeUploadTimer = null;
        }
        if (this.syncDebounceTimer) {
            clearTimeout(this.syncDebounceTimer);
            this.syncDebounceTimer = null;
        }
        if (this.progressHintTimer) {
            clearTimeout(this.progressHintTimer);
            this.progressHintTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        if (this.player) {
            this.player.destroy();
        }
    }
}
