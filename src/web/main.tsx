import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { captureSetupLink } from "./app/setupLink.ts";
import { registerProductionServiceWorker } from "./app/swRegistration.ts";
import "./styles.css";

captureSetupLink();

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);

registerProductionServiceWorker();
