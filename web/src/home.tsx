// home.html: mounts the home page, the live channels with recordings and clips below them.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Home } from "./components/Home.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Home />
  </StrictMode>,
);
