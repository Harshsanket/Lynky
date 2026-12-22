import { readRedirectCode } from "./lib/redirect-path.js";
import { mountRedirect } from "./pages/redirect-view.js";

const root = document.getElementById("redirect-root");
// Keep refresh and sharing on the public link after a failed form submission.
if (root.dataset.code) history.replaceState(null, "", "/" + root.dataset.code);
mountRedirect(root, root.dataset.code || readRedirectCode(window.location.pathname));
