import MonacoEditor from "@monaco-editor/react";
import { useEffect, useRef, useState } from "react";
import { ACTIONS } from "../../../constants/Events";

function Editor({ socketRef, roomid, onCodeChange, language, passcode }) {
  const editorRef = useRef(null);
  const remoteCodeRef = useRef(null);
  const [code, setCode] = useState(passcode || ""); // Default to empty string

  useEffect(() => {
    const socket = socketRef.current;
    if (!socket) return;

    // Listen for code changes from other users
    const handleRemoteChange = ({ roomid: changedRoomId, newCode }) => {
      if (changedRoomId !== roomid) return;
      remoteCodeRef.current = newCode;
      setCode(newCode);
      onCodeChange?.(newCode);
    };

    socket.on(ACTIONS.EDITOR_CHANGE, handleRemoteChange);

    return () => {
      socket.off(ACTIONS.EDITOR_CHANGE, handleRemoteChange);
    };
  }, [socketRef, roomid, onCodeChange]);

  // Handle Code Changes
  const handleCodeChange = (newCode) => {
    setCode(newCode);

    if (onCodeChange) {
      onCodeChange(newCode);
    }

    if (newCode === remoteCodeRef.current) {
      remoteCodeRef.current = null;
      return;
    }
    remoteCodeRef.current = null;

    if (socketRef.current) {
      socketRef.current.emit(ACTIONS.EDITOR_CHANGE, { roomid, code: newCode });
    }
  };

  return (
    <MonacoEditor
      height="500px"
      language={language || "javascript"}
      value={code}
      onChange={handleCodeChange}
      theme="vs-dark"
    />
  );
}

export default Editor;
