import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { measureActiveTime } from "./utils/activeTime";
import "./index.css";
// Last on purpose: Fluent look for every page without its own redesign.
import "./styles/fluent.css";
// One popup style: forms as side panels, questions as small centre boxes.
import "./styles/popups.css";

measureActiveTime();

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
