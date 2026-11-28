import {beforeEach, describe, expect, it, vi} from "vitest";
import {logger} from "../src/lib/logger";
import * as store from "../src/lib/store";
import type {Zh} from "../src/lib/types";
import {fzZosung, tzZosung} from "../src/lib/zosung";
import {mockDevice} from "./utils";

const endpoint = (modelID = "TS1201", ieeeAddr = "0x12345678") => mockDevice({modelID, ieeeAddr, endpoints: [{ID: 1}]}).getEndpoint(1);
const send = (ep: Zh.Endpoint, code = "first") => tzZosung.zosung_ir_code_to_send.convertSet(ep, "ir_code_to_send", code, {} as never);
const learn = (ep: Zh.Endpoint, value: string) => tzZosung.zosung_learn_ir_code.convertSet(ep, "learn_ir_code", value, {} as never);
const receive = (code: "01" | "02" | "04", ep: Zh.Endpoint, seq: number) =>
    fzZosung[`zosung_send_ir_code_${code}`].convert({} as never, {endpoint: ep, data: {seq, position: 0}} as never, vi.fn(), {}, {} as never);
const complete = async (ep: Zh.Endpoint, seq: number) => {
    await receive("02", ep, seq);
    await receive("04", ep, seq);
};
const lastCode00Seq = (ep: Zh.Endpoint) => vi.mocked(ep.command).mock.lastCall?.[2].seq;

beforeEach(() => {
    vi.restoreAllMocks();
    store.clear();
    vi.useFakeTimers();
});

it("waits for completion before sending the next code with the next sequence", async () => {
    const ep = endpoint();
    store.putValue(ep, "seq", 0xfffe);
    const first = send(ep);
    const second = send(ep, "second");
    await vi.advanceTimersByTimeAsync(0);
    expect(ep.command).toHaveBeenCalledTimes(1);
    expect(lastCode00Seq(ep)).toBe(0xffff);
    await complete(ep, 0xffff);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(lastCode00Seq(ep)).toBe(0);
    expect(store.getValue(ep, "irMessageInfo").data).toContain("second");
    await complete(ep, 0);
    await second;
});

it("waits for one endpoint to complete before starting another", async () => {
    const a = endpoint();
    const b = endpoint("TS1201", "0x87654321");
    const first = send(a);
    const second = send(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.command).not.toHaveBeenCalled();
    await complete(a, 0);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(b.command).toHaveBeenCalledTimes(1);
    await complete(b, 0);
    await second;
});

it("always uses sequence zero for ZG-IR01", async () => {
    const ep = endpoint("ZG-IR01");
    const first = send(ep);
    const second = send(ep, "second");
    await vi.advanceTimersByTimeAsync(0);
    await complete(ep, 0);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(lastCode00Seq(ep)).toBe(0);
    await complete(ep, 0);
    await second;
});

it("releases the queue when Code00 or Code05 fails", async () => {
    const ep = endpoint();
    vi.mocked(ep.command).mockRejectedValueOnce(new Error("disconnected"));
    await expect(send(ep)).rejects.toThrow("disconnected");

    const second = send(ep, "second");
    const failure = expect(second).rejects.toThrow("disconnected");
    await vi.advanceTimersByTimeAsync(0);
    await receive("02", ep, 1);
    vi.mocked(ep.command).mockRejectedValueOnce(new Error("disconnected"));
    await expect(receive("04", ep, 1)).rejects.toThrow("disconnected");
    await failure;

    const third = send(ep, "third");
    await vi.advanceTimersByTimeAsync(0);
    await complete(ep, 2);
    await third;
});

it("times out a missing completion and rejects its late completion", async () => {
    const ep = endpoint();
    const first = send(ep);
    const failure = expect(first).rejects.toThrow("timed out");
    const second = send(ep, "second");
    await vi.advanceTimersByTimeAsync(7999);
    expect(ep.command).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(ep.command).toHaveBeenCalledTimes(2);
    await expect(complete(ep, 0)).rejects.toThrow("Unexpected sequence");
    await complete(ep, 1);
    await second;
});

it("retries Code00 until the first chunk request and ignores an earlier Code04", async () => {
    const ep = endpoint();
    const sending = send(ep);
    await vi.advanceTimersByTimeAsync(0);
    await receive("01", ep, 0);
    await receive("04", ep, 0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ep.command).toHaveBeenCalledTimes(2);
    await receive("02", ep, 0);
    await vi.advanceTimersByTimeAsync(4000);
    // Code00, retried Code00 and Code03
    expect(ep.command).toHaveBeenCalledTimes(3);
    await receive("04", ep, 0);
    await sending;
});

it("sends while learning is active", async () => {
    const ep = endpoint();
    await learn(ep, "ON");
    const sending = send(ep);
    await vi.advanceTimersByTimeAsync(0);
    expect(ep.command).toHaveBeenCalledTimes(2);
    expect(ep.command).toHaveBeenLastCalledWith("zosungIRTransmit", "zosungSendIRCode00", expect.anything(), expect.anything());
    await complete(ep, 0);
    await sending;
});

it("does not queue a send behind repeated learn starts", async () => {
    const ep = endpoint();
    await learn(ep, "ON");
    await learn(ep, "ON");
    await learn(ep, "ON");
    const sending = send(ep);
    await vi.advanceTimersByTimeAsync(0);
    expect(ep.command).toHaveBeenCalledTimes(4);
    expect(ep.command).toHaveBeenLastCalledWith("zosungIRTransmit", "zosungSendIRCode00", expect.anything(), expect.anything());
    await complete(ep, 0);
    await sending;
});

it("sends the study command that matches a learn start and stop", async () => {
    const ep = endpoint();
    await learn(ep, "ON");
    await learn(ep, "OFF");
    expect(ep.command).toHaveBeenNthCalledWith(
        1,
        "zosungIRControl",
        "zosungControlIRCommand00",
        {data: Buffer.from(JSON.stringify({study: 0}))},
        expect.anything(),
    );
    expect(ep.command).toHaveBeenNthCalledWith(
        2,
        "zosungIRControl",
        "zosungControlIRCommand00",
        {data: Buffer.from(JSON.stringify({study: 1}))},
        expect.anything(),
    );
});

const code00 = (ep: Zh.Endpoint, seq: number, length: number) =>
    fzZosung.zosung_send_ir_code_00.convert({} as never, {endpoint: ep, data: {seq, length}} as never, vi.fn(), {}, {} as never);
const code03 = (ep: Zh.Endpoint, seq: number, position: number, msgpart: number[]) =>
    fzZosung.zosung_send_ir_code_03.convert(
        {} as never,
        {endpoint: ep, data: {seq, position, msgpart: Buffer.from(msgpart), msgpartcrc: msgpart.reduce((a, b) => a + b, 0) % 0x100}} as never,
        vi.fn(),
        {},
        {} as never,
    );
const code05 = (ep: Zh.Endpoint, seq: number) =>
    fzZosung.zosung_send_ir_code_05.convert({} as never, {endpoint: ep, data: {seq}} as never, vi.fn(), {}, {} as never);

it("assembles a learned code when the device echoes only the low 8 bits of a sequence above 255", async () => {
    const ep = endpoint("ZG-IR01");
    await code00(ep, 1853, 4);
    await code03(ep, 1853 & 0xff, 0, [1, 2, 3, 4]);
    expect(vi.mocked(ep.command).mock.lastCall?.[1]).toBe("zosungSendIRCode04");
    expect(vi.mocked(ep.command).mock.lastCall?.[2].seq).toBe(61);
    await expect(code05(ep, 1853 & 0xff)).resolves.toMatchObject({learned_ir_code: Buffer.from([1, 2, 3, 4]).toString("base64")});
    expect(store.getValue(ep, "irMessageInfo")).toBeUndefined();
});

it("keeps exact matching for other models", async () => {
    const ep = endpoint("TS1201");
    await code00(ep, 0x101, 4);
    await expect(code03(ep, 0x01, 0, [1, 2, 3, 4])).rejects.toThrow("Unexpected sequence");
    await expect(code05(ep, 0x01)).rejects.toThrow("Unexpected sequence");
});

it("does not let a leftover send-side Code04 clear a learn buffer", async () => {
    const ep = endpoint("ZG-IR01");
    await code00(ep, 0x100, 4);
    await expect(receive("04", ep, 0)).rejects.toThrow("Unexpected sequence");
    expect(store.getValue(ep, "irMessageInfo").seq).toBe(0x100);
});

it("ignores a truncated-seq Code05 before all parts were received", async () => {
    const ep = endpoint("ZG-IR01");
    await code00(ep, 0x200, 4);
    await expect(code05(ep, 0)).resolves.toBeUndefined();
    expect(store.getValue(ep, "irMessageInfo").seq).toBe(0x200);
    await code03(ep, 0, 0, [1, 2, 3, 4]);
    await expect(code05(ep, 0)).resolves.toMatchObject({learned_ir_code: Buffer.from([1, 2, 3, 4]).toString("base64")});
});

it("rejects a sequence whose low byte differs", async () => {
    const ep = endpoint("ZG-IR01");
    await code00(ep, 1853, 4);
    await expect(code03(ep, 62, 0, [1, 2, 3, 4])).rejects.toThrow("Unexpected sequence");
    await expect(code03(ep, 0x1000 | 61, 0, [1, 2, 3, 4])).rejects.toThrow("Unexpected sequence");
    await expect(code05(ep, 0)).rejects.toThrow("Unexpected sequence");
});

it("keeps exact sequence matching for transfers started by us", async () => {
    const ep = endpoint();
    store.putValue(ep, "seq", 0x100);
    const sending = send(ep);
    await vi.advanceTimersByTimeAsync(0);
    expect(lastCode00Seq(ep)).toBe(0x101);
    await receive("02", ep, 0x101);
    await expect(receive("04", ep, 0x01)).rejects.toThrow("Unexpected sequence");
    expect(store.getValue(ep, "irMessageInfo").seq).toBe(0x101);
    await receive("04", ep, 0x101);
    await sending;
});

describe("duplicate parts", () => {
    const learnTwoParts = async () => {
        const ep = endpoint("ZG-IR01");
        await code00(ep, 5, 6);
        await code03(ep, 5, 0, [1, 2, 3, 4]);
        vi.mocked(ep.command).mockClear();
        return ep;
    };

    it("ignores an identical part inside the received prefix at debug level", async () => {
        const ep = await learnTwoParts();
        const error = vi.spyOn(logger, "error");
        const debug = vi.spyOn(logger, "debug");
        await code03(ep, 5, 0, [1, 2, 3, 4]);
        await code03(ep, 5, 2, [3, 4]);
        expect(ep.command).not.toHaveBeenCalled();
        expect(store.getValue(ep, "irMessageInfo").data.position).toBe(4);
        expect(error).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledWith(expect.stringContaining("Ignoring already received IR code part"), expect.anything());
        await code03(ep, 5, 4, [5, 6]);
        await expect(code05(ep, 5)).resolves.toMatchObject({learned_ir_code: Buffer.from([1, 2, 3, 4, 5, 6]).toString("base64")});
    });

    it.each([
        ["differing bytes", 0, [1, 2, 9, 4]],
        ["partial overlap", 2, [3, 4, 5, 6]],
    ])("logs an error for %s", async (_name, position, part) => {
        const ep = await learnTwoParts();
        const error = vi.spyOn(logger, "error");
        await code03(ep, 5, position, part);
        expect(ep.command).not.toHaveBeenCalled();
        expect(store.getValue(ep, "irMessageInfo").data.position).toBe(4);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("Unexpected IR code position"), expect.anything());
    });
});
