// Start only on protected routes. The app adopts this script or retries after failure.
{
  const { paths, widget } = document.currentScript.dataset;
  const currentPath = location.pathname.replace(/\/$/, '') || '/';
  if (paths === '*' || paths.split(' ').includes(currentPath)) {
    const script = document.createElement('script');
    script.id = 'lynky-turnstile';
    script.async = true;
    script.fetchPriority = 'high';
    script.src = widget;
    script.onerror = () => script.remove();
    document.head.appendChild(script);
  }
}
