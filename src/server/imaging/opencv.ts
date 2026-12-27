interface Resource {
	delete(): void;
}

/** Keep WASM handles local to a synchronous operation, even if a later allocation fails. */
export function withCvResources<T>(work: (own: <R extends Resource>(value: R) => R) => T): T {
	const handles: Resource[] = [];
	try {
		return work((value) => {
			handles.push(value);
			return value;
		});
	} finally {
		for (const handle of handles.reverse()) handle.delete();
	}
}
