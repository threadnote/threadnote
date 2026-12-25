import type {MouseEvent} from 'react';
import ReactMarkdown from 'react-markdown';
import {contentHref} from '../lib/site';

/** One line of Markdown inside another element: links, code and bold text, without a paragraph of its own. */
export function InlineText({
  children,
  onLinkClick,
}: {
  children: string;
  onLinkClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <ReactMarkdown
      components={{
        p: ({children: text}) => <>{text}</>,
        a: ({href = '', children: text}) => (
          <a className="home-link" href={contentHref(href)} onClick={onLinkClick}>
            {text}
          </a>
        ),
      }}
    >
      {children}
    </ReactMarkdown>
  );
}
