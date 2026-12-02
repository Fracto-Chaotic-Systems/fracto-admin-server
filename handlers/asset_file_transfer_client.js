import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import {
  transfer_hash,
  transfer_error,
} from "@fracto/sdk/utils/InstrumentTransfer.js";
import { instrument_request } from "./instrument_transfer_client.js";
import {
  download_instrument_file,
  upload_instrument_file,
} from "./instrument_transfer_binary.js";

const OWNER = transfer_hash("asset-file-transfer-local-admin");
function local_connection(owner = OWNER) {
  if (!process.env.FRACTO_INTERNAL_SERVICE_TOKEN)
    throw transfer_error("storage_not_ready", 503);
  return {
    url: `http://127.0.0.1:${Number(process.env.FRACTO_ASSET_PORT || 3003)}/internal/asset-file-transfer`,
    headers: internal_service_headers({ "x-fracto-transfer-owner": owner }),
  };
}
export function local_asset_request(suffix, options = {}, owner) {
  const c = local_connection(owner);
  return instrument_request(c.url + suffix, { ...options, headers: c.headers });
}
export function peer_asset_request(peer, suffix, options = {}) {
  return instrument_request(
    `${peer.endpoint}/asset-file-transfer/peer${suffix}`,
    { ...options, headers: { "x-fracto-sync-token": peer.token } },
  );
}
export function local_asset_download(suffix, options = {}, owner) {
  const c = local_connection(owner);
  return download_instrument_file(c.url + suffix, {
    ...options,
    headers: c.headers,
    allow_empty: true,
  });
}
export function local_asset_upload(suffix, options = {}, owner) {
  const c = local_connection(owner);
  return upload_instrument_file(c.url + suffix, {
    ...options,
    headers: c.headers,
  });
}
export function peer_asset_upload(peer, suffix, options = {}) {
  return upload_instrument_file(
    `${peer.endpoint}/asset-file-transfer/peer${suffix}`,
    { ...options, headers: { "x-fracto-sync-token": peer.token } },
  );
}
