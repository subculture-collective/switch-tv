// channel.html: the page of one channel (#247), at ?name=<channel>&tab=<tab>.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Channel } from "./components/Channel.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Channel />
  </StrictMode>,
);
