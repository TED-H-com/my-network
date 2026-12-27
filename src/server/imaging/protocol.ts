import type { ErrorBody } from "../../shared/errors.ts";
import type { Quad } from "../../shared/geometry.ts";
import type { QuadDetection } from "./types.ts";

interface Size {
	width: number;
	height: number;
}

export interface Pixels extends Size {
	data: Uint8Array;
}

export type Operation =
	| { kind: "warmup" }
	| ({ kind: "detect" } & Pixels)
	| ({ kind: "warp"; quad: Quad; output: Size } & Pixels)
	| ({ kind: "project"; quad: Quad; output: Size; shadow: boolean } & Pixels)
	| ({ kind: "align"; transform: number[]; side: number } & Pixels);

export interface Results {
	warmup: number;
	detect: QuadDetection | undefined;
	warp: Uint8Array;
	project: { face: Uint8Array; card: Uint8Array; shade?: Uint8Array };
	align: Uint8Array;
}

export type Request = { id: number; operation: Operation };
export type Reply = { id: number } & ({ result: Results[keyof Results] } | ErrorBody);
