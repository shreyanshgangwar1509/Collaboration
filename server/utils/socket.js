import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { ACTIONS } from "../constants/Events.js";
import { io } from "../index.js";
import Group from '../models/group.model.js';
import Message from '../models/message.model.js';
import { User } from '../models/user.model.js';
import { logActivity } from './activity-logger.js';
import { getJwtSecret } from './token.js';

dotenv.config();

const userSocketMap = {};
const globalOnlineUsers = new Map(); // Store userId -> { userId, name, socketId }
const whiteboardStates = new Map();
const roomTypeLabels = {
  code: "CodeLab",
  docs: "Docs",
  photo: "PhotoStudio",
  ppt: "Presentation",
  whiteboard: "Whiteboard",
};

const getSocketRoomName = (roomType, roomId) => `${roomType}:${roomId}`;

const getTypedRoomId = (socket, roomId, expectedType) => {
  const normalizedRoomId = typeof roomId === "string" ? roomId.trim().toLowerCase() : "";
  const expectedPrefix = `${expectedType}-`;
  if (normalizedRoomId.startsWith(expectedPrefix) && normalizedRoomId.length > expectedPrefix.length) {
    return normalizedRoomId;
  }

  const actualType = normalizedRoomId.split("-")[0];
  const actualLabel = roomTypeLabels[actualType];
  const expectedLabel = roomTypeLabels[expectedType];
  socket.emit(ACTIONS.ROOM_ERROR, {
    message: actualLabel
      ? `This room ID belongs to ${actualLabel}, not ${expectedLabel}.`
      : `Generate a room ID for ${expectedLabel} before joining.`,
  });
  return null;
};

const getDisplayName = (name, fallback) =>
  typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : fallback;

const broadcastPresence = (ioInstance) => {
  try {
    const users = Array.from(globalOnlineUsers.values());
    ioInstance.emit(ACTIONS.GLOBAL_PRESENCE, users);
  } catch (err) {
    console.error("Error broadcasting presence:", err.message);
  }
};

const getAllConnectedClients = (roomId) => {
  try {
    return Array.from(io.sockets.adapter.rooms.get(roomId) || []).map(
      (socketId) => ({
        socketId,
        name: userSocketMap[socketId]?.name || "Anonymous",
        userId: userSocketMap[socketId]?.user?._id,
      })
    );
  } catch (err) {
    console.error("Error getting connected clients:", err.message);
    return [];
  }
};

const socketIo = (ioInstance) => {
  ioInstance.on(ACTIONS.CONNECTION, async (socket) => {
    let currentUser = null;

    try {
      const token = socket.handshake.auth?.token;
      if (!token) {
        socket.emit(ACTIONS.AUTH_ERROR, { message: "No token provided" });
        socket.disconnect(true);
        return;
      }

      const secret = getJwtSecret();
      let decodedData;
      try {
        decodedData = jwt.verify(token, secret);
      } catch (jwtErr) {
        socket.emit(ACTIONS.AUTH_ERROR, { message: "Invalid or expired token" });
        socket.disconnect(true);
        return;
      }

      currentUser = await User.findById(decodedData.userId);
      if (!currentUser) {
        socket.emit(ACTIONS.AUTH_ERROR, { message: "User not found" });
        socket.disconnect(true);
        return;
      }

      const user = currentUser;

      // Add to global presence
      globalOnlineUsers.set(user._id.toString(), {
        userId: user._id,
        name: user.name,
        socketId: socket.id,
      });
      broadcastPresence(ioInstance);

      // Safe handler wrapper to prevent unhandled socket events from crashing server
      const safeHandler = (fn) => (...args) => {
        try {
          fn(...args);
        } catch (err) {
          console.error(`Socket event error (${socket.id}):`, err.message);
        }
      };

      // ─────────────────────────────────────────
      // CHAT ROOM EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN_ROOM, async (groupId) => {
        try {
          if (!mongoose.isValidObjectId(groupId)) {
            socket.emit(ACTIONS.ROOM_ERROR, { message: "This chat group does not exist." });
            return;
          }
          const group = await Group.findById(groupId).select("members");
          if (!group?.members.some(member => member.equals(user._id))) {
            socket.emit(ACTIONS.ROOM_ERROR, { message: "You are not a member of this chat group." });
            return;
          }

          const roomName = getSocketRoomName("chat", groupId);
          socket.join(roomName);
          userSocketMap[socket.id] = { user, name: user.name, room: roomName };

          const usersInRoom = getAllConnectedClients(roomName);
          ioInstance.in(roomName).emit(ACTIONS.USERS_IN_ROOM, usersInRoom);
          ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
            type: "USER_JOINED",
            message: `${user.name} has joined`,
            user,
          });
          logActivity(user._id, 'CHAT', 'Joined Group Chat', groupId);
        } catch (err) {
          console.error(`Socket room join error (${socket.id}):`, err.message);
          socket.emit(ACTIONS.ROOM_ERROR, { message: "Could not join this chat group." });
        }
      });

      socket.on(ACTIONS.LEAVE_ROOM, safeHandler((groupId) => {
        if (!groupId) return;
        const roomName = getSocketRoomName("chat", groupId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      socket.on(ACTIONS.NEW_MESSAGE, async ({ content, groupId } = {}, acknowledge = () => {}) => {
        try {
          if (!mongoose.isValidObjectId(groupId) || typeof content !== "string" || !content.trim()) {
            acknowledge({ error: "A valid group and message are required." });
            return;
          }
          if (content.length > 5000) {
            acknowledge({ error: "Message exceeds maximum length of 5000 characters." });
            return;
          }

          const roomName = getSocketRoomName("chat", groupId);
          if (!socket.rooms.has(roomName)) {
            acknowledge({ error: "Join this group before sending a message." });
            return;
          }

          const message = await Message.create({
            sender: user._id,
            content: content.trim(),
            group: groupId,
          });
          const savedMessage = {
            _id: message._id,
            content: message.content,
            sender: { _id: user._id, name: user.name, email: user.email, avatar: user.avatar },
            group: groupId,
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
          };
          socket.to(roomName).emit(ACTIONS.MESSAGE_RECEIVED, savedMessage);
          acknowledge({ message: savedMessage });
        } catch (err) {
          console.error(`Socket message error (${socket.id}):`, err.message);
          acknowledge({ error: "Message could not be sent. Please try again." });
        }
      });

      socket.on(ACTIONS.TYPING, safeHandler(({ groupId, username }) => {
        if (groupId) {
          const roomName = getSocketRoomName("chat", groupId);
          if (socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.USER_TYPING, { username: username || user.name });
        }
      }));

      socket.on(ACTIONS.STOP_TYPING, safeHandler(({ groupId }) => {
        if (groupId) {
          const userInfo = userSocketMap[socket.id];
          const roomName = getSocketRoomName("chat", groupId);
          if (socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.USER_STOP_TYPING, { username: userInfo?.name || user.name });
        }
      }));

      // ─────────────────────────────────────────
      // CODE EDITOR EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "code");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("code", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        socket.join(roomName);
        const clients = getAllConnectedClients(roomName);
        clients.forEach(({ socketId }) => {
          ioInstance.to(socketId).emit(ACTIONS.JOINED, {
            clients,
            name: displayName,
            socketId: socket.id,
          });
        });
      }));

      socket.on(ACTIONS.JOIN_EDITOR, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "code");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("code", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        socket.join(roomName);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        const usersInRoom = getAllConnectedClients(roomName);
        ioInstance.in(roomName).emit(ACTIONS.USERS_IN_EDITOR, usersInRoom);
        ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
          type: "USER_JOINED",
          message: `${displayName} has joined the editor`,
          user,
        });
        logActivity(user._id, 'CODE', 'Joined Collaborative Editor', typedRoomId);
      }));

      socket.on(ACTIONS.EDITOR_CHANGE, safeHandler(({ roomid, code }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "code");
        const roomName = typedRoomId && getSocketRoomName("code", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.EDITOR_CHANGE, { roomid: typedRoomId, newCode: code });
      }));

      socket.on(ACTIONS.LEAVE_EDITOR, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "code");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("code", typedRoomId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]?.room === roomName) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      // ─────────────────────────────────────────
      // WHITEBOARD EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN_WHITEBOARD, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "whiteboard");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("whiteboard", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        socket.join(roomName);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        const usersInRoom = getAllConnectedClients(roomName);
        ioInstance.in(roomName).emit(ACTIONS.USERS_IN_WHITEBOARD, usersInRoom);
        ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
          type: "USER_JOINED",
          message: `${displayName} joined Whiteboard`,
          user,
        });
        const currentCanvas = whiteboardStates.get(roomName);
        if (currentCanvas) socket.emit(ACTIONS.CANVAS_DATA, { roomId: typedRoomId, data: currentCanvas });
        logActivity(user._id, 'WHITEBOARD', 'Joined Whiteboard Session', typedRoomId);
      }));

      socket.on(ACTIONS.CANVAS_DATA, safeHandler((data) => {
        const roomName = userSocketMap[socket.id]?.room;
        if (!roomName?.startsWith("whiteboard:") || !socket.rooms.has(roomName)) return;
        if (typeof data?.data !== "string" || !data.data.startsWith("data:image/")) return;
        whiteboardStates.set(roomName, data.data);
        socket.to(roomName).emit(ACTIONS.CANVAS_DATA, data);
      }));

      socket.on(ACTIONS.CANVAS_STROKE, safeHandler((stroke) => {
        const roomName = userSocketMap[socket.id]?.room;
        if (!roomName?.startsWith("whiteboard:") || !socket.rooms.has(roomName)) return;
        if (!stroke?.from || !stroke?.to || typeof stroke.color !== "string" || !Number.isFinite(stroke.lineWidth)) return;
        socket.to(roomName).emit(ACTIONS.CANVAS_STROKE, stroke);
      }));

      socket.on(ACTIONS.WHITEBOARD_CLEAR, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "whiteboard");
        const roomName = typedRoomId && getSocketRoomName("whiteboard", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) {
          whiteboardStates.delete(roomName);
          socket.to(roomName).emit(ACTIONS.WHITEBOARD_CLEAR);
        }
      }));

      socket.on(ACTIONS.LEAVE_WHITEBOARD, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "whiteboard");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("whiteboard", typedRoomId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]?.room === roomName) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      // ─────────────────────────────────────────
      // DOCS EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN_DOC, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "docs");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("docs", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        socket.join(roomName);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        const usersInRoom = getAllConnectedClients(roomName);
        ioInstance.in(roomName).emit(ACTIONS.USERS_IN_DOC, usersInRoom);
        ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
          type: "USER_JOINED",
          message: `${displayName} has joined Docs`,
          user,
        });
        logActivity(user._id, 'DOCS', 'Joined Docs Studio', typedRoomId);
      }));

      socket.on(ACTIONS.DOC_CHANGE, safeHandler(({ roomid, content }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "docs");
        const roomName = typedRoomId && getSocketRoomName("docs", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.DOC_CHANGE, { roomid: typedRoomId, content });
      }));

      socket.on(ACTIONS.LEAVE_DOC, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "docs");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("docs", typedRoomId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]?.room === roomName) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      // ─────────────────────────────────────────
      // PPT EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN_PPT, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "ppt");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("ppt", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        socket.join(roomName);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        const usersInRoom = getAllConnectedClients(roomName);
        ioInstance.in(roomName).emit(ACTIONS.USERS_IN_PPT, usersInRoom);
        ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
          type: "USER_JOINED",
          message: `${displayName} joined PPT Studio`,
          user,
        });
        logActivity(user._id, 'PPT', 'Joined PPT Studio', typedRoomId);
      }));

      socket.on(ACTIONS.PPT_SLIDE_ADD, safeHandler(({ roomid, slide }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "ppt");
        const roomName = typedRoomId && getSocketRoomName("ppt", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PPT_SLIDE_ADD, { slide });
      }));

      socket.on(ACTIONS.PPT_SLIDE_UPDATE, safeHandler(({ roomid, slide }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "ppt");
        const roomName = typedRoomId && getSocketRoomName("ppt", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PPT_SLIDE_UPDATE, { slide });
      }));

      socket.on(ACTIONS.PPT_SLIDE_DELETE, safeHandler(({ roomid, slideId }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "ppt");
        const roomName = typedRoomId && getSocketRoomName("ppt", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PPT_SLIDE_DELETE, { slideId });
      }));

      socket.on(ACTIONS.PPT_CURRENT_SLIDE, safeHandler(({ roomid, slideIndex }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "ppt");
        const roomName = typedRoomId && getSocketRoomName("ppt", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PPT_CURRENT_SLIDE, { slideIndex });
      }));

      socket.on(ACTIONS.LEAVE_PPT, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "ppt");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("ppt", typedRoomId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]?.room === roomName) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      // ─────────────────────────────────────────
      // PHOTO STUDIO EVENTS
      // ─────────────────────────────────────────
      socket.on(ACTIONS.JOIN_PHOTO, safeHandler(({ roomId, name }) => {
        const typedRoomId = getTypedRoomId(socket, roomId, "photo");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("photo", typedRoomId);
        const displayName = getDisplayName(name, user.name);
        socket.join(roomName);
        userSocketMap[socket.id] = { user, name: displayName, room: roomName };
        const usersInRoom = getAllConnectedClients(roomName);
        ioInstance.in(roomName).emit(ACTIONS.USERS_IN_PHOTO, usersInRoom);
        ioInstance.in(roomName).emit(ACTIONS.NOTIFICATION, {
          type: "USER_JOINED",
          message: `${displayName} joined Photo Studio`,
          user,
        });
        logActivity(user._id, 'PHOTO', 'Joined Photo Studio', typedRoomId);
      }));

      socket.on(ACTIONS.PHOTO_OBJECT_ADD, safeHandler(({ roomid, obj }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "photo");
        const roomName = typedRoomId && getSocketRoomName("photo", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PHOTO_OBJECT_ADD, { obj });
      }));

      socket.on(ACTIONS.PHOTO_OBJECT_MODIFY, safeHandler(({ roomid, obj }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "photo");
        const roomName = typedRoomId && getSocketRoomName("photo", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PHOTO_OBJECT_MODIFY, { obj });
      }));

      socket.on(ACTIONS.PHOTO_OBJECT_DELETE, safeHandler(({ roomid, objId }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "photo");
        const roomName = typedRoomId && getSocketRoomName("photo", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PHOTO_OBJECT_DELETE, { objId });
      }));

      socket.on(ACTIONS.PHOTO_CANVAS_STATE, safeHandler(({ roomid, state }) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "photo");
        const roomName = typedRoomId && getSocketRoomName("photo", typedRoomId);
        if (roomName && socket.rooms.has(roomName)) socket.to(roomName).emit(ACTIONS.PHOTO_CANVAS_STATE, { state });
      }));

      socket.on(ACTIONS.LEAVE_PHOTO, safeHandler((roomid) => {
        const typedRoomId = getTypedRoomId(socket, roomid, "photo");
        if (!typedRoomId) return;
        const roomName = getSocketRoomName("photo", typedRoomId);
        socket.leave(roomName);
        if (userSocketMap[socket.id]?.room === roomName) {
          delete userSocketMap[socket.id];
          ioInstance.in(roomName).emit(ACTIONS.USER_LEFT, user?._id);
        }
      }));

      // ─────────────────────────────────────────
      // DISCONNECT
      // ─────────────────────────────────────────
      socket.on(ACTIONS.DISCONNECT, () => {
        try {
          const userData = userSocketMap[socket.id];
          if (userData?.room) {
            ioInstance.in(userData.room).emit(ACTIONS.USER_LEFT, userData.user?._id);
          }
          delete userSocketMap[socket.id];

          if (user?._id) {
            globalOnlineUsers.delete(user._id.toString());
            broadcastPresence(ioInstance);
          }
        } catch (discErr) {
          console.error("Error during socket disconnect cleanup:", discErr.message);
        }
      });

    } catch (error) {
      console.error("Socket auth error:", error.message);
      socket.emit(ACTIONS.AUTH_ERROR, { message: "Authentication failed" });
      socket.disconnect(true);
    }
  });
};

export default socketIo;
