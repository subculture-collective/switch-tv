// chat.html: the chat panel on its own, as a pop-out. With no video, messages show as they arrive.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ChatPanel } from "./components/ChatPanel.tsx";
import { ChatSettings } from "./components/ChatSettings.tsx";
import { chatConfig } from "./config.ts";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

import "./styles/zaal.css";

const config = chatConfig(import.meta.env, location.search);

createRoot(root).render(
  <StrictMode>
    <main className="chat-page">
      <header className="chat-page-head">
        <h1>Zaal chat</h1>
        <ChatSettings />
      </header>
      <ChatPanel config={config} />
    </main>
  </StrictMode>,
);
