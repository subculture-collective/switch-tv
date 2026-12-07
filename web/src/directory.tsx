// directory.html: mounts the live channels list.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Directory } from "./components/Directory.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Directory />
  </StrictMode>,
);
