// The WebSocket layer's public surface. Split by concern (TB-280):
// ./connections the socket registries, ./access who may receive,
// ./delivery broadcasts and revocations, ./hub the adapter and batching,
// ./events the subscriptions; this file also registers them on import.
export {
  addConnection,
  addUserConnection,
  type ProjectConnection,
  projectConnections,
  removeConnection,
  removeUserConnection,
  type UserConnection,
  userConnections,
} from "./connections";
export {
  broadcastToUser,
  closeIfSessionRevoked,
  closeProjectConnections,
  deliverToLocalUserConnections,
  revokeSessionConnections,
  revokeUserConnections,
  revokeWorkspaceConnections,
} from "./delivery";
export {
  adapter,
  broadcastToProject,
  initializeWebSocketAdapter,
  shutdownWebSocketAdapter,
} from "./hub";
import "./events";
