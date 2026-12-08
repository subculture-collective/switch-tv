// search.html: a placeholder for the search results page (#241). The top bar's search field
// sends its term here as ?q=.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Search } from "./components/Search.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Search />
  </StrictMode>,
);
