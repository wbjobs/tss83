import os
import json
import time
import uuid
import hashlib
from typing import Dict, List, Optional, Tuple
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Depends, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
import redis.asyncio as redis
from dotenv import load_dotenv

from models import (
    UserLogin, UserToken, AudioState, RelayRequest,
    RelayCommand, WebSocketMessage, DeviceVolumePref,
    SyncProgressRequest, SyncProgressCommand, DeviceListUpdate, DeviceInfo
)

load_dotenv()

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
FADE_DURATION = float(os.getenv("FADE_DURATION", "3.0"))
SECRET_KEY = os.getenv("SECRET_KEY", "audio_relay_secret_key_2024")
MAX_DEVICES_PER_USER = 3

redis_client: Optional[redis.Redis] = None
active_connections: Dict[str, Dict[str, WebSocket]] = {}


def get_redis_client() -> redis.Redis:
    return redis_client


@asynccontextmanager
async def lifespan(app: FastAPI):
    global redis_client
    redis_client = redis.from_url(REDIS_URL, decode_responses=True)
    try:
        await redis_client.ping()
        print("Connected to Redis successfully")
    except Exception as e:
        print(f"Warning: Could not connect to Redis: {e}")
    yield
    if redis_client:
        await redis_client.close()
        print("Redis connection closed")


app = FastAPI(title="Audio Relay Service", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory="../frontend"), name="static")


def hash_password(password: str) -> str:
    return hashlib.sha256((password + SECRET_KEY).encode()).hexdigest()


def generate_token(username: str) -> str:
    return hashlib.sha256(f"{username}{time.time()}{SECRET_KEY}".encode()).hexdigest()


async def get_user_from_token(token: str) -> Optional[str]:
    if not redis_client:
        return None
    user_id = await redis_client.get(f"token:{token}")
    return user_id


@app.get("/")
async def root():
    return FileResponse("../frontend/index.html")


@app.get("/player")
async def player_page():
    return FileResponse("../frontend/player.html")


@app.post("/api/login", response_model=UserToken)
async def login(login_data: UserLogin):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    stored_pw = await redis_client.get(f"user:{login_data.username}:password")
    
    if stored_pw is None:
        hashed_pw = hash_password(login_data.password)
        await redis_client.set(f"user:{login_data.username}:password", hashed_pw)
    else:
        hashed_pw = hash_password(login_data.password)
        if stored_pw != hashed_pw:
            raise HTTPException(status_code=401, detail="Invalid password")
    
    token = generate_token(login_data.username)
    await redis_client.set(f"token:{token}", login_data.username, ex=86400)
    
    return UserToken(token=token, username=login_data.username)


@app.get("/api/audio/state/{user_id}")
async def get_audio_state(user_id: str):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    state_key = f"user:{user_id}:audio_state"
    state_data = await redis_client.get(state_key)
    
    if state_data is None:
        return {
            "user_id": user_id,
            "audio_url": "",
            "progress": 0.0,
            "is_playing": False,
            "device_id": "",
            "timestamp": time.time()
        }
    
    return json.loads(state_data)


@app.post("/api/audio/state")
async def update_audio_state(state: AudioState):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    state_key = f"user:{state.user_id}:audio_state"
    state.timestamp = time.time()
    
    await redis_client.set(state_key, state.model_dump_json())
    
    message = WebSocketMessage(
        type="state_update",
        data=state.model_dump()
    )
    await broadcast_to_user(state.user_id, message.model_dump_json())
    
    return {"status": "success", "state": state.model_dump()}


@app.post("/api/device/volume")
async def set_device_volume(pref: DeviceVolumePref):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    pref.timestamp = time.time()
    volume_key = f"user:{pref.user_id}:device:{pref.device_id}:volume"
    await redis_client.set(volume_key, json.dumps({
        "volume": pref.volume,
        "timestamp": pref.timestamp
    }))
    
    return {"status": "success", "volume": pref.volume}


@app.get("/api/device/volume/{user_id}/{device_id}")
async def get_device_volume(user_id: str, device_id: str):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    volume_key = f"user:{user_id}:device:{device_id}:volume"
    data = await redis_client.get(volume_key)
    
    if data is None:
        return {"user_id": user_id, "device_id": device_id, "volume": 0.7, "timestamp": time.time()}
    
    return {"user_id": user_id, "device_id": device_id, **json.loads(data)}


@app.get("/api/user/{user_id}/devices")
async def get_user_devices(user_id: str):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    devices = []
    
    if user_id in active_connections:
        for device_id in active_connections[user_id].keys():
            volume_key = f"user:{user_id}:device:{device_id}:volume"
            vol_data = await redis_client.get(volume_key)
            volume = json.loads(vol_data)["volume"] if vol_data else None
            devices.append(DeviceInfo(
                device_id=device_id,
                connected=True,
                volume=volume
            ))
    
    return {"user_id": user_id, "devices": [d.model_dump() for d in devices]}


async def handle_sync_progress(sync_req: SyncProgressRequest):
    if not redis_client:
        return None
    
    sync_now = time.time()
    
    state_key = f"user:{sync_req.user_id}:audio_state"
    state = AudioState(
        user_id=sync_req.user_id,
        audio_url=sync_req.audio_url,
        progress=sync_req.progress,
        is_playing=sync_req.is_playing,
        device_id=sync_req.device_id,
        timestamp=sync_now
    )
    await redis_client.set(state_key, state.model_dump_json())
    
    sync_cmd = SyncProgressCommand(
        type="sync_progress",
        user_id=sync_req.user_id,
        from_device_id=sync_req.device_id,
        audio_url=sync_req.audio_url,
        progress=sync_req.progress,
        is_playing=sync_req.is_playing,
        timestamp=sync_now
    )
    
    await broadcast_to_user(sync_req.user_id, sync_cmd.model_dump_json())
    await broadcast_device_list(sync_req.user_id)
    
    return sync_cmd


@app.post("/api/sync/progress")
async def sync_progress_endpoint(sync_req: SyncProgressRequest):
    result = await handle_sync_progress(sync_req)
    if result is None:
        raise HTTPException(status_code=503, detail="Redis not available")
    return {"status": "success", "command": result.model_dump()}


@app.post("/api/relay")
async def initiate_relay(relay_request: RelayRequest):
    if not redis_client:
        raise HTTPException(status_code=503, detail="Redis not available")
    
    relay_now = time.time()
    
    state_key = f"user:{relay_request.user_id}:audio_state"
    state_data = await redis_client.get(state_key)
    
    if state_data is None:
        raise HTTPException(status_code=404, detail="No audio state found")
    
    audio_state = json.loads(state_data)
    current_progress = audio_state["progress"]
    audio_url = audio_state["audio_url"]
    
    if audio_state["is_playing"]:
        elapsed = relay_now - audio_state["timestamp"]
        current_progress += elapsed
    
    relay_command = RelayCommand(
        type="relay",
        user_id=relay_request.user_id,
        from_device_id=relay_request.from_device_id,
        to_device_id=relay_request.to_device_id,
        audio_url=audio_url,
        progress=current_progress,
        fade_duration=FADE_DURATION,
        timestamp=relay_now
    )
    
    await broadcast_to_user(relay_request.user_id, relay_command.model_dump_json())
    
    new_state = AudioState(
        user_id=relay_request.user_id,
        audio_url=audio_url,
        progress=current_progress,
        is_playing=True,
        device_id=relay_request.to_device_id,
        timestamp=relay_now
    )
    await redis_client.set(state_key, new_state.model_dump_json())
    
    return {"status": "success", "command": relay_command.model_dump()}


async def broadcast_to_user(user_id: str, message: str, exclude_device_id: Optional[str] = None):
    if user_id in active_connections:
        connections = active_connections[user_id]
        disconnected = []
        for dev_id, conn in connections.items():
            if exclude_device_id and dev_id == exclude_device_id:
                continue
            try:
                await conn.send_text(message)
            except Exception:
                disconnected.append(dev_id)
        for dev_id in disconnected:
            del connections[dev_id]


async def broadcast_device_list(user_id: str):
    if not redis_client or user_id not in active_connections:
        return
    
    devices = []
    for device_id in active_connections[user_id].keys():
        volume_key = f"user:{user_id}:device:{device_id}:volume"
        vol_data = await redis_client.get(volume_key)
        volume = json.loads(vol_data)["volume"] if vol_data else None
        devices.append(DeviceInfo(
            device_id=device_id,
            connected=True,
            volume=volume
        ))
    
    update_msg = DeviceListUpdate(
        type="device_list",
        user_id=user_id,
        devices=devices
    )
    
    await broadcast_to_user(user_id, update_msg.model_dump_json())


async def cleanup_device_connection(user_id: str, websocket: WebSocket):
    if user_id not in active_connections:
        return
    
    to_remove = None
    for dev_id, conn in active_connections[user_id].items():
        if conn == websocket:
            to_remove = dev_id
            break
    
    if to_remove:
        del active_connections[user_id][to_remove]
        if not active_connections[user_id]:
            del active_connections[user_id]
    
    if user_id in active_connections:
        await broadcast_device_list(user_id)


@app.websocket("/ws/{token}")
async def websocket_endpoint(websocket: WebSocket, token: str):
    await websocket.accept()
    
    user_id = await get_user_from_token(token)
    if user_id is None:
        await websocket.send_text(json.dumps({"type": "error", "data": {"message": "Invalid token"}}))
        await websocket.close()
        return
    
    current_count = len(active_connections.get(user_id, {}))
    if current_count >= MAX_DEVICES_PER_USER:
        await websocket.send_text(json.dumps({
            "type": "error",
            "data": {"message": f"Maximum {MAX_DEVICES_PER_USER} devices allowed per user"}
        }))
        await websocket.close()
        return
    
    if user_id not in active_connections:
        active_connections[user_id] = {}
    device_id = str(uuid.uuid4())
    active_connections[user_id][device_id] = websocket
    
    try:
        await websocket.send_text(json.dumps({
            "type": "connected",
            "data": {
                "device_id": device_id,
                "user_id": user_id,
                "max_devices": MAX_DEVICES_PER_USER
            }
        }))
        
        await broadcast_device_list(user_id)
        
        while True:
            data = await websocket.receive_text()
            try:
                message = json.loads(data)
                msg_type = message.get("type")
                
                if msg_type == "ping":
                    client_timestamp = message.get("data", {}).get("timestamp", 0) if message.get("data") else 0
                    await websocket.send_text(json.dumps({
                        "type": "pong",
                        "data": {
                            "client_timestamp": client_timestamp,
                            "server_timestamp": time.time()
                        }
                    }))
                
                elif msg_type == "state_update":
                    state_data = message.get("data", {})
                    state = AudioState(**state_data)
                    await update_audio_state(state)
                
                elif msg_type == "volume_update":
                    vol_data = message.get("data", {})
                    vol_pref = DeviceVolumePref(
                        user_id=user_id,
                        device_id=vol_data.get("device_id", device_id),
                        volume=float(vol_data.get("volume", 0.7)),
                        timestamp=time.time()
                    )
                    await set_device_volume(vol_pref)
                    await broadcast_device_list(user_id)
                
                elif msg_type == "sync_progress":
                    sync_data = message.get("data", {})
                    sync_req = SyncProgressRequest(
                        user_id=user_id,
                        device_id=device_id,
                        audio_url=sync_data.get("audio_url", ""),
                        progress=float(sync_data.get("progress", 0.0)),
                        is_playing=bool(sync_data.get("is_playing", False)),
                        timestamp=time.time()
                    )
                    await handle_sync_progress(sync_req)
                
                elif msg_type == "relay_request":
                    relay_data = message.get("data", {})
                    relay_req = RelayRequest(
                        from_device_id=relay_data.get("from_device_id", device_id),
                        to_device_id=device_id,
                        user_id=user_id
                    )
                    await initiate_relay(relay_req)
                
            except json.JSONDecodeError:
                await websocket.send_text(json.dumps({"type": "error", "data": {"message": "Invalid JSON"}}))
            except Exception as inner_e:
                print(f"WS inner error for {user_id}/{device_id}: {inner_e}")
                await websocket.send_text(json.dumps({
                    "type": "error",
                    "data": {"message": str(inner_e)}
                }))
    
    except WebSocketDisconnect:
        await cleanup_device_connection(user_id, websocket)
    
    except Exception as e:
        print(f"WebSocket error for user {user_id}: {e}")
        await cleanup_device_connection(user_id, websocket)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
