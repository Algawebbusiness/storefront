/**
 * RFC 8941 Structured Field Values for HTTP — the subset UCP needs.
 *
 * UCP carries its own headers in this syntax (`UCP-Agent: profile="…"`) and
 * RFC 9421 / RFC 9530 build on it (`Signature-Input`, `Signature`,
 * `Content-Digest`). Parsing follows RFC 8941 §4.2 to the letter, because a
 * lenient parser is how two components end up disagreeing about what a
 * signature covered: anything outside the grammar is rejected, never guessed.
 *
 * Bare items map to JS values as follows: Integer/Decimal → `number`,
 * String → `string`, Token → {@link Token}, Byte Sequence → {@link ByteSequence},
 * Boolean → `boolean`.
 */

export class Token {
	constructor(readonly value: string) {}
}

export class ByteSequence {
	constructor(readonly bytes: Uint8Array) {}
}

export type BareItem = number | string | boolean | Token | ByteSequence;
export type Parameters = Map<string, BareItem>;

export interface Item {
	kind: "item";
	value: BareItem;
	params: Parameters;
}

export interface InnerList {
	kind: "inner-list";
	items: Item[];
	params: Parameters;
}

export type Member = Item | InnerList;
export type Dictionary = Map<string, Member>;

export class StructuredFieldError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StructuredFieldError";
	}
}

const LCALPHA = /[a-z]/;
const ALPHA = /[A-Za-z]/;
const DIGIT = /[0-9]/;
const KEY_CHAR = /[a-z0-9_\-.*]/;
// tchar (RFC 9110 §5.6.2) plus ":" and "/" (RFC 8941 §3.3.4).
const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z:/]/;
const BASE64_CHAR = /[A-Za-z0-9+/=]/;

class Parser {
	private pos = 0;
	constructor(private readonly input: string) {}

	private peek(): string | undefined {
		return this.input[this.pos];
	}
	private consume(): string {
		const c = this.input[this.pos];
		if (c === undefined) throw new StructuredFieldError("Unexpected end of input");
		this.pos++;
		return c;
	}
	private eof(): boolean {
		return this.pos >= this.input.length;
	}
	private skipSP(): void {
		while (this.peek() === " ") this.pos++;
	}
	private skipOWS(): void {
		while (this.peek() === " " || this.peek() === "\t") this.pos++;
	}

	/** RFC 8941 §4.2: leading/trailing SP, nothing left over. */
	run<T>(parse: () => T): T {
		if (/[^\x20-\x7E\t]/.test(this.input)) throw new StructuredFieldError("Non-ASCII or control character");
		this.skipSP();
		const value = parse();
		this.skipSP();
		if (!this.eof()) throw new StructuredFieldError(`Unexpected character at ${this.pos}`);
		return value;
	}

	dictionary(): Dictionary {
		const dict: Dictionary = new Map();
		while (!this.eof()) {
			const key = this.key();
			let member: Member;
			if (this.peek() === "=") {
				this.consume();
				member = this.itemOrInnerList();
			} else {
				member = { kind: "item", value: true, params: this.parameters() };
			}
			dict.set(key, member);
			this.skipOWS();
			if (this.eof()) return dict;
			if (this.consume() !== ",") throw new StructuredFieldError("Expected ',' between dictionary members");
			this.skipOWS();
			if (this.eof()) throw new StructuredFieldError("Trailing comma in dictionary");
		}
		return dict;
	}

	list(): Member[] {
		const members: Member[] = [];
		while (!this.eof()) {
			members.push(this.itemOrInnerList());
			this.skipOWS();
			if (this.eof()) return members;
			if (this.consume() !== ",") throw new StructuredFieldError("Expected ',' between list members");
			this.skipOWS();
			if (this.eof()) throw new StructuredFieldError("Trailing comma in list");
		}
		return members;
	}

	itemOrInnerList(): Member {
		return this.peek() === "(" ? this.innerList() : this.item();
	}

	innerList(): InnerList {
		this.consume(); // "("
		const items: Item[] = [];
		while (!this.eof()) {
			this.skipSP();
			if (this.peek() === ")") {
				this.consume();
				return { kind: "inner-list", items, params: this.parameters() };
			}
			items.push(this.item());
			const next = this.peek();
			if (next !== " " && next !== ")") throw new StructuredFieldError("Malformed inner list");
		}
		throw new StructuredFieldError("Unterminated inner list");
	}

	item(): Item {
		const value = this.bareItem();
		return { kind: "item", value, params: this.parameters() };
	}

	parameters(): Parameters {
		const params: Parameters = new Map();
		while (this.peek() === ";") {
			this.consume();
			this.skipSP();
			const key = this.key();
			let value: BareItem = true;
			if (this.peek() === "=") {
				this.consume();
				value = this.bareItem();
			}
			params.set(key, value);
		}
		return params;
	}

	key(): string {
		const first = this.peek();
		if (first === undefined || !(LCALPHA.test(first) || first === "*")) {
			throw new StructuredFieldError("Malformed key");
		}
		let key = "";
		while (!this.eof() && KEY_CHAR.test(this.peek()!)) key += this.consume();
		return key;
	}

	bareItem(): BareItem {
		const c = this.peek();
		if (c === undefined) throw new StructuredFieldError("Missing value");
		if (c === "-" || DIGIT.test(c)) return this.number();
		if (c === '"') return this.string();
		if (c === "*" || ALPHA.test(c)) return this.token();
		if (c === ":") return this.byteSequence();
		if (c === "?") return this.boolean();
		throw new StructuredFieldError(`Unexpected character '${c}'`);
	}

	number(): number {
		let sign = 1;
		if (this.peek() === "-") {
			this.consume();
			sign = -1;
		}
		if (this.eof() || !DIGIT.test(this.peek()!)) throw new StructuredFieldError("Malformed number");
		let digits = "";
		let isDecimal = false;
		while (!this.eof()) {
			const c = this.peek()!;
			if (DIGIT.test(c)) digits += this.consume();
			else if (c === "." && !isDecimal) {
				if (digits.length > 12) throw new StructuredFieldError("Decimal integer part too long");
				isDecimal = true;
				digits += this.consume();
			} else break;
			if (!isDecimal && digits.length > 15) throw new StructuredFieldError("Integer too long");
			if (isDecimal && digits.length > 16) throw new StructuredFieldError("Decimal too long");
		}
		if (isDecimal) {
			if (digits.endsWith(".")) throw new StructuredFieldError("Decimal without fraction");
			if (digits.length - digits.indexOf(".") - 1 > 3)
				throw new StructuredFieldError("Too many fraction digits");
		}
		return sign * Number(digits);
	}

	string(): string {
		this.consume(); // opening quote
		let out = "";
		for (;;) {
			if (this.eof()) throw new StructuredFieldError("Unterminated string");
			const c = this.consume();
			if (c === "\\") {
				if (this.eof()) throw new StructuredFieldError("Dangling escape");
				const next = this.consume();
				if (next !== '"' && next !== "\\") throw new StructuredFieldError("Invalid escape");
				out += next;
			} else if (c === '"') {
				return out;
			} else if (c < " " || c > "~") {
				throw new StructuredFieldError("Invalid string character");
			} else {
				out += c;
			}
		}
	}

	token(): Token {
		let out = "";
		while (!this.eof() && TOKEN_CHAR.test(this.peek()!)) out += this.consume();
		return new Token(out);
	}

	byteSequence(): ByteSequence {
		this.consume(); // ":"
		let b64 = "";
		while (!this.eof() && this.peek() !== ":") {
			const c = this.consume();
			if (!BASE64_CHAR.test(c)) throw new StructuredFieldError("Invalid byte sequence character");
			b64 += c;
		}
		if (this.eof()) throw new StructuredFieldError("Unterminated byte sequence");
		this.consume(); // ":"
		try {
			return new ByteSequence(base64ToBytes(b64));
		} catch {
			throw new StructuredFieldError("Invalid base64 in byte sequence");
		}
	}

	boolean(): boolean {
		this.consume(); // "?"
		const c = this.consume();
		if (c === "1") return true;
		if (c === "0") return false;
		throw new StructuredFieldError("Invalid boolean");
	}
}

export function parseDictionary(input: string): Dictionary {
	const p = new Parser(input);
	return p.run(() => p.dictionary());
}

export function parseList(input: string): Member[] {
	const p = new Parser(input);
	return p.run(() => p.list());
}

export function parseItem(input: string): Item {
	const p = new Parser(input);
	return p.run(() => p.item());
}

// ─── Serialization (RFC 8941 §4.1) ───────────────────────────────────────────

export function serializeBareItem(value: BareItem): string {
	if (typeof value === "boolean") return value ? "?1" : "?0";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new StructuredFieldError("Non-finite number");
		if (Number.isInteger(value)) {
			if (Math.abs(value) > 999_999_999_999_999) throw new StructuredFieldError("Integer out of range");
			return String(value);
		}
		const rounded = Math.round(value * 1000) / 1000;
		return String(rounded);
	}
	if (typeof value === "string") {
		if (/[^\x20-\x7E]/.test(value)) throw new StructuredFieldError("String with non-printable character");
		return `"${value.replace(/[\\"]/g, (m) => `\\${m}`)}"`;
	}
	if (value instanceof Token) {
		if (!/^[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*$/.test(value.value)) {
			throw new StructuredFieldError("Invalid token");
		}
		return value.value;
	}
	return `:${bytesToBase64(value.bytes)}:`;
}

export function serializeParameters(params: Parameters): string {
	let out = "";
	for (const [key, value] of params) {
		out += `;${key}`;
		if (value !== true) out += `=${serializeBareItem(value)}`;
	}
	return out;
}

export function serializeItem(item: Item): string {
	return serializeBareItem(item.value) + serializeParameters(item.params);
}

export function serializeInnerList(list: InnerList): string {
	return `(${list.items.map(serializeItem).join(" ")})${serializeParameters(list.params)}`;
}

export function serializeMember(member: Member): string {
	return member.kind === "inner-list" ? serializeInnerList(member) : serializeItem(member);
}

export function serializeDictionary(dict: Dictionary): string {
	const parts: string[] = [];
	for (const [key, member] of dict) {
		if (member.kind === "item" && member.value === true) parts.push(key + serializeParameters(member.params));
		else parts.push(`${key}=${serializeMember(member)}`);
	}
	return parts.join(", ");
}

// ─── Small helpers ───────────────────────────────────────────────────────────

export function item(value: BareItem, params: Parameters = new Map()): Item {
	return { kind: "item", value, params };
}

export function base64ToBytes(b64: string): Uint8Array {
	if (b64.length % 4 !== 0 && !/^[A-Za-z0-9+/]*$/.test(b64)) throw new Error("bad base64");
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}
