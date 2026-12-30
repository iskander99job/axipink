export type TerrainRevision = number;
export type TerrainHash = string;

export interface TerrainChunk {
  column: number;
  row: number;
  rings: number[][];
}

export interface TerrainUpdate {
  revision: TerrainRevision;
  hash: TerrainHash;
  chunks: TerrainChunk[];
  full: boolean;
}
