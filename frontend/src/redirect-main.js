import { readRedirectCode } from "./lib/redirect-path.js";
import { mountRedirect } from "./pages/redirect-view.js";

mountRedirect(document.getElementById("redirect-root"), readRedirectCode(window.location.pathname));
