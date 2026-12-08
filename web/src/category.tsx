// category.html: a category's page, with live, videos and clips tabs.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Category } from "./components/Category.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Category />
  </StrictMode>,
);
