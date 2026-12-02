import { configured_peers } from "@fracto/sdk/utils/SyncPeers.js";
import { canonical_asset_manifest } from "@fracto/sdk/utils/AssetFileTransfer.js";
import { InstrumentTransferJobs } from "./instrument_transfer_jobs.js";
import {
  create_instrument_peer_router,
  create_instrument_transfer_router,
} from "./instrument_transfer.js";
import {
  local_asset_request,
  peer_asset_request,
  local_asset_download,
  local_asset_upload,
  peer_asset_upload,
} from "./asset_file_transfer_client.js";

export const create_asset_file_jobs = (options = {}) =>
  new InstrumentTransferJobs({
    local: local_asset_request,
    remote: peer_asset_request,
    download: local_asset_download,
    upload: peer_asset_upload,
    canonical: canonical_asset_manifest,
    capability_kind: "asset-library",
    ...options,
  });
export const create_asset_file_peer_router = (options = {}) =>
  create_instrument_peer_router({
    local: local_asset_request,
    upload: local_asset_upload,
    allow_empty_files: true,
    ...options,
  });
export function create_asset_file_transfer_router({
  peers = () => configured_peers(),
  jobs = create_asset_file_jobs({ peers }),
  ...options
} = {}) {
  return create_instrument_transfer_router({ peers, jobs, ...options });
}
