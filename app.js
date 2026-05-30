/**
 * WatchParty - A Zero-Config API for synchronized video watching and WebRTC reactions.
 * 
 * END-DEVELOPER USAGE:
 * ====================
 * import WatchParty from './lib.js';
 * 
 * const party = new WatchParty({
 *     roomId: 'family-room-1',
 *     mainVideoElement: document.getElementById('my-movie-player'),
 *     reactionsContainer: document.getElementById('camera-grid-div')
 * });
 * 
 * party.join(); // Automatically gets camera, connects WebRTC, and maps DOM elements!
 */

class WatchParty {
    constructor(config) {
        // Automatically infer WebSocket URL from window location if none is provided
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        this.wsUrl = config.wsUrl || `${protocol}//${window.location.host}/ws`;

        this.roomId = config.roomId;
        this.mainVideo = config.mainVideoElement;           // The <video> playing the movie
        this.reactionsGrid = config.reactionsContainer;     // A <div> to auto-inject camera feeds into

        this.clientId = Math.random().toString(36).substring(2, 15);
        this.socket = null;
        this.localStream = null;

        this.peerConnections = {};
        this.dataChannels = {};
        this.remoteVideoDOM = {}; // Tracks auto-injected <video> tags for peers

        this.isSyncing = false; // Lock to prevent infinite ping-pong loops
        this.iceServers = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

        this._bindVideoSyncEvents();
    }

    /**
     * Start the engine. Requests AV permissions, connects to WebSocket, and joins the mesh.
     */
    async join() {
        if (!this.mainVideo || !this.reactionsGrid) {
            console.error("WatchParty: mainVideoElement or reactionsContainer missing in config.");
            return;
        }

        // 1. Get User AV
        try {
            this.localStream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: "user" },
                audio: true
            });
            this._injectVideoToGrid('local', this.localStream, true);
        } catch (err) {
            console.warn("WatchParty: Could not get Camera/Mic. Joining as spectator.", err);
        }

        // 2. Connect to Server
        this.socket = new WebSocket(`${this.wsUrl}/${this.roomId}/${this.clientId}`);

        this.socket.onopen = () => console.log("WatchParty: WebSockets Connected.");

        this.socket.onmessage = async (event) => {
            const msg = JSON.parse(event.data);

            if (msg.type === 'existing-users') {
                msg.users.forEach(uid => this._createPeerConnection(uid, true));
            } else if (msg.type === 'webrtc-signal') {
                await this._handleWebRTCSignal(msg);
            } else if (msg.type === 'user-left') {
                this._removePeer(msg.userId);
            } else if (msg.type === 'sync-event') {
                // Sync received via WebSocket relay (guaranteed delivery)
                this._applyRemoteSync(msg.payload);
            }
        };
    }

    /**
     * DOM MAGIC: Automatically injects new <video> elements into the container when peers join
     */
    _injectVideoToGrid(id, stream, isLocal = false) {
        const video = document.createElement('video');
        video.id = `wp-peer-${id}`;
        video.srcObject = stream;
        video.autoplay = true;
        video.playsInline = true;
        video.style.width = '100%';
        video.style.borderRadius = '8px';
        video.style.border = isLocal ? '2px solid green' : '1px solid gray';

        if (isLocal) {
            video.muted = true; // Don't hear yourself
            video.style.transform = 'scaleX(-1)'; // Mirror
            video.classList.add("person")
        }

        this.reactionsGrid.appendChild(video);
        this.remoteVideoDOM[id] = video;
    }

    /**
     * DOM MAGIC: Automatically removes the <video> element when a peer leaves
     */
    _removeVideoFromGrid(id) {
        const video = this.remoteVideoDOM[id];
        if (video) {
            video.remove();
            delete this.remoteVideoDOM[id];
        }
    }

    /**
     * STATE ENGINE: Automatically hijacks HTML5 Video Play/Pause/Seek events
     */
    _bindVideoSyncEvents() {
        if (!this.mainVideo) return;

        const broadcast = (eventName) => {
            if (this.isSyncing) return; // Prevent infinite event loops
            const payload = {
                event: eventName,
                time: this.mainVideo.currentTime,
                ts: Date.now()
            };

            // PRIMARY: Send via WebSocket (guaranteed delivery)
            this._sendWsMessage({ type: 'sync-event', payload });

            // BONUS: Also send via Data Channels for lowest latency
            const payloadStr = JSON.stringify(payload);
            Object.values(this.dataChannels).forEach(dc => {
                if (dc.readyState === 'open') dc.send(payloadStr);
            });
        };

        this.mainVideo.addEventListener('play', () => broadcast('PLAY'));
        this.mainVideo.addEventListener('pause', () => broadcast('PAUSE'));
        this.mainVideo.addEventListener('seeked', () => broadcast('SEEK'));
    }

    /**
     * STATE ENGINE: Applies remote changes to the local video player instantly
     */
    _applyRemoteSync(data) {
        try {
            // Accept both string (from DataChannel) and object (from WebSocket)
            const parsed = typeof data === 'string' ? JSON.parse(data) : data;
            const { event, time, ts } = parsed;

            // Deduplicate: ignore if we just processed a sync within 200ms
            const now = Date.now();
            if (this._lastSyncTs && (now - this._lastSyncTs) < 200) return;
            this._lastSyncTs = now;

            this.isSyncing = true;

            const latencySec = Math.max(0, (now - ts) / 1000);

            if (event === 'PLAY') {
                this.mainVideo.currentTime = time + latencySec;
                this.mainVideo.play().catch(e => console.warn("WatchParty: Autoplay restricted.", e));
            } else if (event === 'PAUSE') {
                this.mainVideo.currentTime = time;
                this.mainVideo.pause();
            } else if (event === 'SEEK') {
                this.mainVideo.currentTime = time;
            }

            setTimeout(() => { this.isSyncing = false; }, 150);
        } catch (e) {
            console.error("WatchParty: Sync corrupted", e);
        }
    }

    // ==========================================
    // INNER WEBRTC BOILERPLATE (Hidden from User)
    // ==========================================

    _createPeerConnection(targetId, isInitiator) {
        const pc = new RTCPeerConnection(this.iceServers);
        this.peerConnections[targetId] = pc;

        if (this.localStream) {
            this.localStream.getTracks().forEach(track => pc.addTrack(track, this.localStream));
        }

        pc.ontrack = (event) => {
            // First time we receive a track, create the DOM element!
            if (!this.remoteVideoDOM[targetId]) {
                this._injectVideoToGrid(targetId, event.streams[0], false);
            }
        };

        pc.onicecandidate = (e) => {
            if (e.candidate) {
                this.socket.send(JSON.stringify({ type: 'webrtc-signal', targetUserId: targetId, signal: e.candidate }));
            }
        };

        if (isInitiator) {
            const dc = pc.createDataChannel('sync');
            this._setupDC(dc, targetId);
            pc.createOffer().then(o => pc.setLocalDescription(o)).then(() => {
                this.socket.send(JSON.stringify({ type: 'webrtc-signal', targetUserId: targetId, signal: pc.localDescription }));
            });
        } else {
            pc.ondatachannel = (e) => this._setupDC(e.channel, targetId);
        }
        return pc;
    }

    _setupDC(dc, targetId) {
        this.dataChannels[targetId] = dc;
        dc.onmessage = (e) => this._applyRemoteSync(e.data);
    }

    async _handleWebRTCSignal(msg) {
        const { senderId, signal } = msg;
        let pc = this.peerConnections[senderId] || this._createPeerConnection(senderId, false);

        if (signal.type === 'offer') {
            await pc.setRemoteDescription(new RTCSessionDescription(signal));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            this.socket.send(JSON.stringify({ type: 'webrtc-signal', targetUserId: senderId, signal: pc.localDescription }));
        } else if (signal.type === 'answer') {
            await pc.setRemoteDescription(new RTCSessionDescription(signal));
        } else if (signal.candidate) {
            await pc.addIceCandidate(new RTCIceCandidate(signal));
        }
    }

    _removePeer(userId) {
        if (this.peerConnections[userId]) this.peerConnections[userId].close();
        if (this.dataChannels[userId]) this.dataChannels[userId].close();

        delete this.peerConnections[userId];
        delete this.dataChannels[userId];

        this._removeVideoFromGrid(userId);
    }

    _sendWsMessage(payload) {
        if (this.socket && this.socket.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(payload));
        }
    }

    quit() {
        Object.values(this.peerConnections).forEach(pc => pc.close());
        this.socket?.close();
        Object.keys(this.remoteVideoDOM).forEach(id => this._removeVideoFromGrid(id));
    }
}

let root = document.getElementById("root")
let video = document.getElementById("video")
let people = document.getElementById("people")

let starter = document.getElementById("starter")
let currentRoomId = null

function switchToStarter() {
    root.classList.add("hidden")
    starter.classList.remove("hidden")
}

function switchToRoot() {
    starter.classList.add("hidden")
    root.classList.remove("hidden")
}

/***
 * <root-container>
 *      <video-container />
 *      <people-container></people-container>
 * </root-container>
 */

function layout() {
    let video_ar = video.clientWidth / video.clientHeight
    let minAxis = Math.min(window.innerHeight, window.innerWidth)
    let P_min = 0.2 * minAxis //10 vmin
    let P_max = 0.35 * minAxis
    let device_ar = window.innerWidth / window.innerHeight

    // |_|_| Horizontal Fitting
    // growing video using P_min as constraint
    let vw_horiz = window.innerWidth - P_min
    let vh_horiz = vw_horiz / video_ar
    if (vh_horiz > window.innerHeight) {
        vh_horiz = window.innerHeight
        vw_horiz = vh_horiz * video_ar

    }
    // growing video using P_max as constraint
    let pw_horiz = window.innerWidth - vw_horiz
    if (pw_horiz > P_max) {
        pw_horiz = P_max
        let nvw_horiz = window.innerWidth - pw_horiz
        let nvh_horiz = nvw_horiz / video_ar
        if (nvh_horiz <= window.innerHeight) {
            vw_horiz = nvw_horiz
            vh_horiz = nvh_horiz
        }
    }
    // calc residual area
    let ra_horiz = (window.innerHeight - vh_horiz) * vw_horiz


    // |-| Vertical Fitting
    // growing video using P_min as constraint
    let vh_vertix = window.innerHeight - P_min
    let vw_vertix = vh_vertix * video_ar
    if (vw_vertix > window.innerWidth) {
        vw_vertix = window.innerWidth
        vh_vertix = vw_vertix / video_ar
    }
    let ph_vertix = window.innerHeight - vh_vertix
    if (ph_vertix > P_max) {
        ph_vertix = P_max
        let nvh_vertix = window.innerHeight - ph_vertix
        let nvw_vertix = nvh_vertix * video_ar
        if (nvw_vertix <= window.innerWidth) {
            vw_vertix = nvw_vertix
            vh_vertix = nvh_vertix
        }
    }
    // calc residual area
    let ra_vertix = (window.innerWidth - vw_vertix) * vh_vertix

    // Step 4: Compare
    let root_flex, video_flex_grow;

    if (ra_horiz <= ra_vertix) {
        root_flex = "row"
        video_flex_grow = vw_horiz / (window.innerWidth - vw_horiz)
        root.style.flexDirection = "row"
        video.style.width = `${vw_horiz}px`
        video.style.height = `${vh_horiz}px`
        people.style.width = `${pw_horiz}px`
        people.style.height = `100%`
        people.style.flexDirection = 'column'
    }
    else {
        root_flex = "column"
        video_flex_grow = vh_vertix / (window.innerHeight - vh_vertix)
        root.style.flexDirection = "column"
        video.style.width = `${vw_vertix}px`
        video.style.height = `${vh_vertix}px`
        people.style.height = `${ph_vertix}px`
        people.style.width = `100%`
        people.style.flexDirection = 'row'
    }
}

// Ensure elements are accessed correctly
const generated_code_div = document.getElementById("generated-code");
const code_gen_btn = document.getElementById("code-gen");
const post_gen_btn = document.getElementById("post-code-gen-join-btn");

function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

function createRoom() {
    const code = generateRoomCode();
    generated_code_div.textContent = code;
    currentRoomId = code

    // Toggle visibility correctly
    code_gen_btn.setAttribute("hidden", "true");
    post_gen_btn.removeAttribute("hidden");
}

function joinCreatedRoom() {
    if (currentRoomId) enterRoom(currentRoomId);
}

function enterRoom(roomId) {
    currentRoomId = roomId;

    // Switch screens
    switchToRoot()
    // Initialize the WatchParty engine
    party = new WatchParty({
        roomId: roomId,
        mainVideoElement: document.getElementById('video'),
        reactionsContainer: document.getElementById('people')
    });
    party.join();
}

// Add event listener to trigger the function
code_gen_btn.addEventListener("click", createRoom);
post_gen_btn.addEventListener("click", joinCreatedRoom)

