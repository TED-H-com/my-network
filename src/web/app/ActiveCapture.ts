import { createContext, type RefObject } from "react";

/** Identifies the upload currently announced by the capture screen. */
export const ActiveCapture = createContext<RefObject<string | undefined> | null>(null);
