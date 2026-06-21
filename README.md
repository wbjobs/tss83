# 跨终端"接力"音频焦点管理服务

一个全栈应用，实现跨设备无缝切换白噪音播放。用户可以在手机浏览器上播放背景白噪音，然后在电脑浏览器上登录同一账号，点击"接力"按钮，实现音频从手机淡出、电脑淡入的无缝切换。

## 技术栈

- **前端**: 原生 JavaScript + Web Audio API (AudioContext)
- **后端**: Python FastAPI + Redis
- **通信**: WebSocket 实时同步

## 功能特性

- 白噪音生成（雨声、森林、海浪、壁炉、风声）
- 实时音频状态同步（播放进度、音量、音频类型）
- 跨设备接力播放，同步淡入淡出（默认 3 秒）
- WebSocket 实时通信
- 用户账号系统（自动注册）
- 响应式设计，支持手机和电脑浏览器

## 项目结构

```
tss83/
├── backend/
│   ├── main.py          # FastAPI 主应用
│   ├── models.py        # 数据模型
│   ├── requirements.txt # Python 依赖
│   └── .env             # 环境变量
├── frontend/
│   ├── index.html       # 登录页面
│   ├── player.html      # 播放器页面
│   ├── css/
│   │   └── style.css    # 样式文件
│   └── js/
│       ├── audio.js     # 音频播放器 (AudioContext)
│       └── app.js       # 主应用逻辑
└── README.md
```

## 安装与运行

### 前置要求

1. Python 3.8+
2. Redis 服务器（本地或远程）
3. 现代浏览器（支持 Web Audio API 和 WebSocket）

### 步骤 1: 启动 Redis

确保 Redis 服务器正在运行。如果使用本地 Redis：

```bash
# Windows (使用 Chocolatey)
choco install redis-64
redis-server

# 或者使用 Docker
docker run -d -p 6379:6379 redis
```

### 步骤 2: 安装 Python 依赖

```bash
cd backend
python -m venv venv

# Windows PowerShell
venv\Scripts\Activate.ps1

# 安装依赖
pip install -r requirements.txt
```

### 步骤 3: 配置环境变量

编辑 `backend/.env` 文件（已创建）：

```
REDIS_URL=redis://localhost:6379/0
FADE_DURATION=3.0
SECRET_KEY=audio_relay_secret_key_2024
```

### 步骤 4: 启动后端服务

```bash
cd backend
python main.py
```

服务将在 `http://localhost:8000` 启动。

### 步骤 5: 使用应用

1. 在手机浏览器打开 `http://<你的电脑IP>:8000`
2. 输入用户名和密码（首次登录自动注册）
3. 点击播放，选择喜欢的白噪音
4. 在电脑浏览器打开同一地址，登录同一账号
5. 点击"接力到本设备"按钮
6. 观察手机端音频淡出，电脑端音频淡入，实现无缝切换

## API 文档

启动服务后访问 `http://localhost:8000/docs` 查看自动生成的 API 文档。

### 主要接口

- `POST /api/login` - 用户登录/注册
- `GET /api/audio/state/{user_id}` - 获取用户音频状态
- `POST /api/audio/state` - 更新音频状态
- `POST /api/relay` - 发起接力请求
- `WS /ws/{token}` - WebSocket 连接

## WebSocket 消息协议

### 客户端发送

```json
// 心跳
{"type": "ping"}

// 状态更新
{
  "type": "state_update",
  "data": {
    "user_id": "username",
    "audio_url": "rain",
    "progress": 12.5,
    "is_playing": true,
    "device_id": "uuid",
    "timestamp": 1234567890.123
  }
}

// 接力请求
{
  "type": "relay_request",
  "data": {
    "from_device_id": "source-uuid",
    "to_device_id": "target-uuid",
    "user_id": "username"
  }
}
```

### 服务端推送

```json
// 连接成功
{
  "type": "connected",
  "data": {
    "device_id": "uuid",
    "user_id": "username"
  }
}

// 接力命令
{
  "type": "relay",
  "user_id": "username",
  "from_device_id": "source-uuid",
  "to_device_id": "target-uuid",
  "audio_url": "rain",
  "progress": 15.2,
  "fade_duration": 3.0,
  "timestamp": 1234567890.123
}
```

## 核心原理

### 时间同步机制

1. 服务端记录接力发起时的服务器时间戳和播放进度
2. 客户端收到接力命令时，根据本地时间与服务器时间的差值，计算调整后的播放进度
3. 确保两端在同一时间点开始淡入淡出

```javascript
const serverTime = command.timestamp;
const localTime = Date.now() / 1000;
const timeDiff = localTime - serverTime;
const adjustedProgress = progress + Math.max(0, timeDiff);
```

### AudioContext 淡入淡出

使用 Web Audio API 的 GainNode 实现平滑的音量变化：

```javascript
// 淡入
fadeGain.gain.setValueAtTime(0, now);
fadeGain.gain.linearRampToValueAtTime(1, now + duration);

// 淡出
fadeGain.gain.setValueAtTime(currentGain, now);
fadeGain.gain.linearRampToValueAtTime(0, now + duration);
```

### 白噪音生成

通过生成随机噪声缓冲区，配合不同的滤波器模拟不同的环境音：

- 雨声：低通滤波器 (1500Hz)
- 森林：带通滤波器 (800Hz)
- 海浪：低通滤波器 (400Hz)
- 壁炉：带通滤波器 (600Hz)
- 风声：低通滤波器 (2000Hz)

## 故障排除

### Redis 连接失败

- 确保 Redis 服务器正在运行
- 检查 `.env` 中的 `REDIS_URL` 配置
- 如果使用远程 Redis，确保网络可达

### 音频无法播放

- 确保浏览器支持 Web Audio API
- 某些浏览器需要用户先交互才能播放音频（点击页面任意位置）
- 检查浏览器控制台是否有错误信息

### WebSocket 连接失败

- 检查防火墙设置
- 确保使用正确的协议（ws:// 或 wss://）
- 检查服务端日志

## 配置选项

在 `backend/.env` 中可配置：

- `FADE_DURATION`: 淡入淡出时长（秒），默认 3.0
- `REDIS_URL`: Redis 连接地址
- `SECRET_KEY`: 用于生成 token 的密钥

## 注意事项

1. 本应用使用白噪音程序生成，不依赖外部音频文件
2. 音频状态存储在 Redis 中，重启服务不会丢失
3. 建议使用相同的网络环境进行测试（手机和电脑在同一 WiFi）
4. 生产环境请使用 HTTPS 和 WSS 协议
5. 密码采用简单哈希存储，生产环境建议使用更安全的方式

## 开发说明

- 后端代码使用 Pydantic 进行数据验证
- 前端代码采用面向对象设计，分离音频播放和 UI 逻辑
- WebSocket 支持自动重连
- 响应式设计适配移动端和桌面端
