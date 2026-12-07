// stage.html: mounts the Stage page.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Stage } from "./components/Stage.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Stage />
  </StrictMode>,
);
