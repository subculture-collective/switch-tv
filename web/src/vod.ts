// Legacy VOD links stay valid, but finished broadcasts now play on the watch page.
const query = new URLSearchParams(location.search);
const params = new URLSearchParams();
const broadcast = query.get("broadcast");
const recording = query.get("recording");
if (broadcast) params.set("broadcast", broadcast);
if (recording) params.set("recording", recording);
location.replace(`/${params.size ? `?${params}` : ""}`);
