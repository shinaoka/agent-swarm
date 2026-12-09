import { describe, expect, it } from "vitest";
import { isPromise } from "../src/chatter.js";

describe("a promise instead of an answer (2026-12-09)", () => {
  it("sees the promise in the languages the swarm speaks", () => {
    const yes = [
      "agy の状況、いま走っているワーカーと直近のレビュー結果を確認して答えます。",
      "確認してから報告します",
      "I'll check the agy workers and report back",
      "Let me look into it and answer shortly",
      "我会确认一下再回复",
      "확인하고 답변드리겠습니다",
    ];
    for (const body of yes) expect(isPromise(body), body).toBe(true);
  });

  it("is not fooled by a report that happens to say what was checked", () => {
    const no = [
      "確認しました: agy-evo2 は head 60431055 で APPROVE、14/14 緑。",
      "I checked #2996: verdict at head is SUCCESS, CI 14/14 green (abc1234).",
      "agy は 3 台中 3 台が正常、失敗 0 件。詳細は #sir-lead-koushi。",
      "p392.2 build 12m, worker evo-w5 alive",
    ];
    for (const body of no) expect(isPromise(body), body).toBe(false);
  });
});
