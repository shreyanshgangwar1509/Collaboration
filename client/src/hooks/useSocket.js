import { useEffect, useRef } from "react";
import { io } from "socket.io-client";
import { ACTIONS } from "../constants/Events";

const ENDPOINT = import.meta.env.VITE_SERVER;

/**
 * Custom hook for socket management with auto-reconnect.
 * @param {boolean} connect - Whether to attempt connection
 * @returns {React.MutableRefObject} socketRef
 */
const useSocket = (connect = true) => {
  const socketRef = useRef(null);

  useEffect(() => {
    if (!connect) return;

    const token = localStorage.getItem("token");
    if (!token) return;

    const socket = io(ENDPOINT, {
      auth: { token },
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    socket.on(ACTIONS.CONNECT, () => {
      console.log("Socket connected:", socket.id);
    });

    socket.on(ACTIONS.AUTH_ERROR, ({ message }) => {
      console.error("Socket auth error:", message);
      socket.disconnect();
    });

    socket.on(ACTIONS.CONNECT_ERROR, (err) => {
      console.warn("Socket connect error:", err.message);
    });

    socketRef.current = socket;

    return () => {
      socket.disconnect();
    };
  }, [connect]);

  return socketRef;
};

export default useSocket;
