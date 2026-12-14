import { describe, expect, it } from "vitest";
import {
	ByteSequence,
	item,
	parseDictionary,
	parseItem,
	parseList,
	serializeDictionary,
	serializeInnerList,
	StructuredFieldError,
	Token,
	type InnerList,
	type Item,
} from "@/lib/channels/ucp/structured-fields";

describe("RFC 8941 dictionary parsing", () => {
	it("parses the UCP-Agent shape", () => {
		const dict = parseDictionary('profile="https://agent.example/profiles/shopping-agent.json"');
		const member = dict.get("profile") as Item;
		expect(member.kind).toBe("item");
		expect(member.value).toBe("https://agent.example/profiles/shopping-agent.json");
	});

	it("parses RFC 9421 Signature-Input with an inner list and parameters", () => {
		const dict = parseDictionary(
			'sig1=("@method" "@authority" "@path" "content-digest");created=1618884473;keyid="test-key-ecc-p256"',
		);
		const sig = dict.get("sig1") as InnerList;
		expect(sig.kind).toBe("inner-list");
		expect(sig.items.map((i) => i.value)).toEqual(["@method", "@authority", "@path", "content-digest"]);
		expect(sig.params.get("created")).toBe(1618884473);
		expect(sig.params.get("keyid")).toBe("test-key-ecc-p256");
	});

	it("parses byte sequences, tokens, booleans and bare keys", () => {
		const dict = parseDictionary("a=:aGVsbG8=:, b=tok/en, c=?0, d, e=-12.5");
		const a = (dict.get("a") as Item).value;
		expect(a).toBeInstanceOf(ByteSequence);
		expect(new TextDecoder().decode((a as ByteSequence).bytes)).toBe("hello");
		expect((dict.get("b") as Item).value).toEqual(new Token("tok/en"));
		expect((dict.get("c") as Item).value).toBe(false);
		expect((dict.get("d") as Item).value).toBe(true);
		expect((dict.get("e") as Item).value).toBe(-12.5);
	});

	it("handles string escapes", () => {
		expect((parseDictionary('k="a\\"b\\\\c"').get("k") as Item).value).toBe('a"b\\c');
	});

	it("keeps the last value of a duplicated key (RFC 8941 §4.2.2)", () => {
		expect((parseDictionary('profile="a", profile="b"').get("profile") as Item).value).toBe("b");
	});

	it.each([
		["trailing comma", 'profile="x",'],
		["illegal token character", "profile=<https://x>"],
		["uppercase key", 'Profile="x"'],
		["unterminated string", 'profile="x'],
		["bad escape", 'k="a\\nb"'],
		["non-ascii", 'k="ž"'],
		["garbage after value", 'k="x" y'],
		["empty value", "k="],
		["integer too long", "k=1234567890123456"],
		["bad boolean", "k=?2"],
	])("rejects %s", (_label, input) => {
		expect(() => parseDictionary(input)).toThrow(StructuredFieldError);
	});

	it("parses lists and items", () => {
		expect(parseList("a, (b c);x=1").length).toBe(2);
		expect(parseItem('"x";y=?1').params.get("y")).toBe(true);
	});
});

describe("RFC 8941 serialization", () => {
	it("serializes an RFC 9421 signature-params inner list", () => {
		const list: InnerList = {
			kind: "inner-list",
			items: [item("@method"), item("@path"), item("signature-agent", new Map([["key", "sig1"]]))],
			params: new Map<string, string | number>([
				["created", 1618884473],
				["keyid", "k1"],
			]),
		};
		expect(serializeInnerList(list)).toBe(
			'("@method" "@path" "signature-agent";key="sig1");created=1618884473;keyid="k1"',
		);
	});

	it("round-trips a dictionary", () => {
		const input = 'sig1=:YWJj:, profile="https://a.example/x"';
		expect(serializeDictionary(parseDictionary(input))).toBe(input);
	});

	it("escapes quotes and backslashes in strings", () => {
		expect(serializeDictionary(new Map([["k", item('a"b\\')]]))).toBe('k="a\\"b\\\\"');
	});
});
