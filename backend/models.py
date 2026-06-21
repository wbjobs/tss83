from pydantic import BaseModel
from typing import Optional, List
from datetime import datetime


class UserLogin(BaseModel):
    username: str
    password: str


class UserToken(BaseModel):
    token: str
    username: str


class AudioState(BaseModel):
    user_id: str
    audio_url: str
    progress: float
    is_playing: bool
    device_id: str
    timestamp: float


class DeviceVolumePref(BaseModel):
    user_id: str
    device_id: str
    volume: float
    timestamp: float


class DeviceInfo(BaseModel):
    device_id: str
    connected: bool = True
    volume: Optional[float] = None


class SyncProgressRequest(BaseModel):
    user_id: str
    device_id: str
    audio_url: str
    progress: float
    is_playing: bool
    timestamp: float


class SyncProgressCommand(BaseModel):
    type: str
    user_id: str
    from_device_id: str
    audio_url: str
    progress: float
    is_playing: bool
    timestamp: float


class RelayRequest(BaseModel):
    from_device_id: str
    to_device_id: str
    user_id: str


class RelayCommand(BaseModel):
    type: str
    user_id: str
    from_device_id: str
    to_device_id: str
    audio_url: str
    progress: float
    fade_duration: float
    timestamp: float


class DeviceListUpdate(BaseModel):
    type: str
    user_id: str
    devices: List[DeviceInfo]


class WebSocketMessage(BaseModel):
    type: str
    data: Optional[dict] = None
