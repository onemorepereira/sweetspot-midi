// A file to the owner's downloads. The page isn't told whether the browser took it, so nothing may say "saved".
export function download({ filename, blob }) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.className = "hidden";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
