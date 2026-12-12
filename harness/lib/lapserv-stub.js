// lapserv-stub.js — サーバー API(api/track.php)のテスト用スタブ
//
// 実 API(認証・保存)の代わりに、
// インメモリで saveTrack/getTrack のみを提供する。保存前に必ず
// RallyCourseBuilder.validate()(構造+面の妥当性)を通す
// (実 API の track.php が保存前にバリデータを通すのと同じ)。

const RallyLapservStub = (function () {
  "use strict";

  let RallyCourseBuilder;
  if (typeof module !== "undefined" && module.exports) {
    RallyCourseBuilder = require("../../public/lib/course-builder.js");
  } else {
    RallyCourseBuilder = typeof window !== "undefined" ? window.RallyCourseBuilder : undefined;
  }

  function createLapservStub() {
    const store = {}; // event code -> track-model

    function saveTrack(event, key, tm) {
      if (!key) return { ok: false, error: "invalid organizer key" };
      const v = RallyCourseBuilder.validate(tm);
      if (!v.ok) return { ok: false, error: "validation failed", details: v.errors };
      store[event] = tm;
      return { ok: true };
    }

    function getTrack(event) {
      return store[event];
    }

    return { saveTrack: saveTrack, getTrack: getTrack };
  }

  return { createLapservStub: createLapservStub };
})();

// Node(テストハーネス)からも使えるように
if (typeof module !== "undefined" && module.exports) module.exports = RallyLapservStub;
