const reloadedKey = 'threadnote-reloaded-for-assets';

/**
 * A deployment removes the hashed files that an open tab still names, so a late import fails. Reload the page once to get
 * the current files. Returns false when the error has another cause, when a reload already happened for this page, or
 * when the server does not answer: a reader without a connection must keep the page.
 */
export async function reloadForNewDeployment(error: unknown): Promise<boolean> {
  // Chrome, Firefox and Safari have no error code for a failed import, only these messages.
  if (!(error instanceof Error) || !/dynamically imported module|importing a module script/iu.test(error.message))
    return false;
  const {pathname} = window.location;
  try {
    if (window.sessionStorage.getItem(reloadedKey) === pathname) return false;
    const response = await fetch(pathname, {method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000)});
    // The reader can open another page during the request.
    if (!response.ok || window.location.pathname !== pathname) return false;
    window.sessionStorage.setItem(reloadedKey, pathname);
  } catch {
    // The server did not answer, or the page cannot store that it already reloaded.
    return false;
  }
  window.location.reload();
  return true;
}
