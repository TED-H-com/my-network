/** A catalog's shape with every text widened to `string`, which the other language must match. */
export type WidenStrings<T> = {
	readonly [K in keyof T]: T[K] extends string ? string : WidenStrings<T[K]>;
};
