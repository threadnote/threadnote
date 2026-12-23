import {Option, Schema} from 'effect';

/** The name of the HTTP entry that the retired organization attach wrote beside the Threadnote entry. */
export const RETIRED_ORG_MCP_NAME = 'threadnote-org';

/** Threadnote wrote an http address only for a loopback host. */
const EndpointSchema = Schema.String.check(
  Schema.isPattern(/^(?:https:\/\/[^\s/?#@]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)\/mcp$/u),
);
const HeadersSchema = Schema.Struct({
  'threadnote-share-id': Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)),
});
const ClientIdSchema = Schema.Literal('threadnote-composer');

const ManagedRetiredOrgEntrySchema = Schema.Union([
  Schema.Struct({
    auth: Schema.Struct({
      CLIENT_ID: ClientIdSchema,
      scopes: Schema.Tuple([
        Schema.Literal('memory:read'),
        Schema.Literal('memory:propose:durable'),
        Schema.Literal('memory:review:durable'),
        Schema.Literal('memory:write:durable'),
        Schema.Literal('memory:write:handoff'),
      ]),
    }),
    headers: HeadersSchema,
    url: EndpointSchema,
  }),
  Schema.Struct({
    headers: HeadersSchema,
    oauth: Schema.Struct({clientId: ClientIdSchema}),
    type: Schema.Literal('http'),
    url: EndpointSchema,
  }),
]);
const decodeManagedRetiredOrgEntry = Schema.decodeUnknownOption(ManagedRetiredOrgEntrySchema, {
  onExcessProperty: 'error',
});

/** Whether the entry has exactly the shape that Threadnote wrote. An entry with any user change is not managed. */
export function isManagedRetiredOrgEntry(entry: unknown): boolean {
  return Option.isSome(decodeManagedRetiredOrgEntry(entry));
}
