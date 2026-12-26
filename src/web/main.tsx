import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CardWall } from "./pages/CardWall.tsx";
import "./styles.css";

const queryClient = new QueryClient({
	defaultOptions: { queries: { staleTime: 15_000, retry: 1 } },
});

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

createRoot(root).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<CardWall />
		</QueryClientProvider>
	</StrictMode>,
);
