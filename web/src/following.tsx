// following.html: the channels the viewer follows.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Following } from "./components/Following.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Following />
  </StrictMode>,
);
