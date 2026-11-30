import { useEffect, useRef } from "react";
import { mountRedirect } from "./redirect-view.js";

export default function Redirect({ code }) {
  const root = useRef(null);
  useEffect(() => mountRedirect(root.current, code), [code]);
  return <div ref={root} />;
}
