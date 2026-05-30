# from fastapi import FastAPI, WebSocket, WebSocketDisconnect
# from fastapi.responses import FileResponse
# from typing import Dict
# import json
# from fastapi.staticfiles import StaticFiles
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from typing import Dict
import json

app = FastAPI()

app.mount("/res", StaticFiles(directory="res"), name="res")

@app.get("/")
async def serve_index():
    return FileResponse("index.html", media_type="text/html")
@app.get("/lib.js")
async def serve_lib():
    return FileResponse(
        "lib.js",
        media_type="application/javascript"
    )

@app.get("/app.js")
async def serve_library():
    return FileResponse("app.js", media_type="application/javascript")

@app.get("/style.css")
async def serve_css():
    return FileResponse("style.css", media_type="text/css")

# Data structure to store rooms and clients: { room_id: { client_id: websocket } }
rooms: Dict[str, Dict[str, WebSocket]] = {}

@app.websocket("/ws/{room_id}/{client_id}")
async def websocket_endpoint(websocket: WebSocket, room_id: str, client_id: str):
    await websocket.accept()
    
    # Initialize room if it doesn't exist
    if room_id not in rooms:
        rooms[room_id] = {}
        
    # Notify existing users that a new client joined
    for existing_client_id, existing_ws in rooms[room_id].items():
        await existing_ws.send_text(json.dumps({
            "type": "user-joined",
            "userId": client_id
        }))
        
    # Send the list of existing users to the new client
    existing_users = list(rooms[room_id].keys())
    await websocket.send_text(json.dumps({
        "type": "existing-users",
        "users": existing_users
    }))
    
    # Add the new client to the room
    rooms[room_id][client_id] = websocket

    try:
        while True:
            data = await websocket.receive_text()
            message = json.loads(data)
            
            # Relay WebRTC signals (Offers, Answers, ICE Candidates)
            if message.get("type") == "webrtc-signal":
                target_user_id = message.get("targetUserId")
                signal = message.get("signal")
                
                if target_user_id in rooms.get(room_id, {}):
                    await rooms[room_id][target_user_id].send_text(json.dumps({
                        "type": "webrtc-signal",
                        "senderId": client_id,
                        "signal": signal
                    }))

            # Relay sync events (Play/Pause/Seek) to ALL other users in the room
            elif message.get("type") == "sync-event":
                for other_id, other_ws in rooms.get(room_id, {}).items():
                    if other_id != client_id:
                        await other_ws.send_text(json.dumps({
                            "type": "sync-event",
                            "senderId": client_id,
                            "payload": message.get("payload")
                        }))
                    
    except WebSocketDisconnect:
        # Handle user disconnection
        if room_id in rooms and client_id in rooms[room_id]:
            del rooms[room_id][client_id]
            
            # Notify others about the disconnection
            for remaining_client_id, remaining_ws in rooms[room_id].items():
                await remaining_ws.send_text(json.dumps({
                    "type": "user-left",
                    "userId": client_id
                }))
            
            # Clean up empty rooms
            if not rooms[room_id]:
                del rooms[room_id]

# To run this file:
# pip install fastapi uvicorn
# uvicorn main:app --host 0.0.0.0 --port 8000
