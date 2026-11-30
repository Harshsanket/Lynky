/**
 * App shell: header, page content (Outlet) and footer.
 */

import { Suspense } from "react";
import { Outlet } from "react-router";
import Header from "./Header";
import Footer from "./Footer";
import ScrollToHash from "../components/ScrollToHash";

const Layout = () => {
  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <div className="flex flex-1 flex-col">
        <Suspense fallback={<p role="status" className="mx-auto p-6 text-sm text-ink-soft">Loading page…</p>}>
          <Outlet />
          <ScrollToHash />
        </Suspense>
      </div>
      <Footer />
    </div>
  );
};

export default Layout;
