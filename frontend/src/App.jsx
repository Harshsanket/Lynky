import { BrowserRouter, Routes, Route, useLocation } from "react-router";
import { Analytics } from "@vercel/analytics/react";
import { lazy } from "react";
import Layout from "./pages/Layout";
import { readRedirectCode } from "./lib/redirect-path.js";

const Home = lazy(() => import("./pages/Home"));
const NotFound = lazy(() => import("./pages/NotFound"));
const API = lazy(() => import("./pages/API"));
const ApiUsage = lazy(() => import("./pages/API_Usage"));
const About = lazy(() => import("./pages/About"));
const Blog = lazy(() => import("./pages/Blog"));
const SysAdmin = lazy(() => import("./pages/SysAdmin"));
const SysAdminEnroll = lazy(() => import("./pages/SysAdminEnroll"));
const IPhoneShortcut = lazy(() => import("./pages/IPhoneShortcut"));
const MCP = lazy(() => import("./pages/MCP"));
const Redirect = lazy(() => import("./pages/Redirect"));
const TempMetrics = import.meta.env.DEV ? lazy(() => import("./pages/TempMetrics")) : NotFound;

function RedirectRoute() {
  const code = readRedirectCode(useLocation().pathname);
  return code ? <Redirect code={code} /> : <Layout />;
}

/**
 * App — site pages use the shared layout and short links use the redirect shell.
 */
function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Home />} />
          <Route path="/blog" element={<Blog />} />
          <Route path="/api" element={<API />} />
          <Route path="/api/usage" element={<ApiUsage />} />
          <Route path="/iphone-shortcut" element={<IPhoneShortcut />} />
          <Route path="/mcp" element={<MCP />} />
          <Route path="/about" element={<About />} />
          <Route path="/sysadmin" element={<SysAdmin />} />
          <Route path="/sysadmin/setup" element={<SysAdminEnroll key="setup" mode="setup" />} />
          <Route path="/sysadmin/recover" element={<SysAdminEnroll key="recovery" mode="recovery" />} />
          <Route path="/temp-metrics" element={<TempMetrics />} />
          <Route path="/not-found" element={<NotFound />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route path="/:code" element={<RedirectRoute />}>
          <Route index element={<NotFound />} />
        </Route>

      </Routes>
      <Analytics />
    </BrowserRouter>
  );
}

export default App;
