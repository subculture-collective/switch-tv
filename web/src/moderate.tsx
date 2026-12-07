// moderate.html: mounts the moderator console.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Moderate } from "./components/Moderate.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Moderate />
  </StrictMode>,
);
