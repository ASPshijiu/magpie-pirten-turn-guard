"""Check real parallel Codex children against persisted Magpie responses. No dispatch."""
import os
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import idle_review as review

home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
file = Path.home() / ".config" / "magpie" / "usage.jsonl"
rows = [r for r in review.records(file) if r.get("kind") == "collab_spawn"
        and r.get("status") == 200 and r.get("response_id")]
assert rows, "missing local subagent history"
providers = {row["provider"] for row in rows}
index = review.usage_index(rows, providers)
combined = {row["response_id"]:row["provider"] for row in rows}
sessions = {row["session"] for row in rows}
matched = defaultdict(list)
for tid, path in review.candidates(home, 0):
    events = review.records(path)
    meta = next(events)["payload"]
    if meta.get("thread_source") != "subagent" or meta.get("session_id") not in sessions:
        continue
    seen = {p["response_id"] for event in events if event["type"] == "token_usage_record"
            and (p := event["payload"]).get("thread_id") == tid and p.get("response_id") in combined}
    if not seen:
        continue
    t = review.summarize(review.records(path), tid, index)
    if t is None:
        continue
    assert t.parent and t.thread != t.session
    expected = Counter(combined[rid] for rid in seen)
    assert t.replies == expected[t.provider]
    assert review.summarize(review.records(path), tid, review.usage_index(rows, set())) is None
    matched[t.session].append(t.replies)
assert any(len(values) > 1 for values in matched.values()), "missing parallel children"
print("offline child replies by shared session:", [sorted(v) for v in matched.values()])
