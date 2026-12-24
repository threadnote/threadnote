import {createContext, useContext} from 'react';

/** The URL being rendered. The browser router and the static page build each provide it. */
export const SiteLocationContext = createContext<URL | undefined>(undefined);

export function useSiteLocation(): URL {
  const location = useContext(SiteLocationContext);
  if (!location) throw new Error('Website pages must render inside a SiteLocationContext provider.');
  return location;
}
