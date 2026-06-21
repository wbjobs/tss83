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


class WebSocketMessage(BaseModel):
    type: str
    data: Optional[dict] = None
