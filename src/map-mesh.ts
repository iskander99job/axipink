import { Buffer, BufferUsage, Container, Geometry, Mesh, Shader } from 'pixi.js';

const vertexHeader = `
  in vec2 aPosition;
  uniform mat3 uProjectionMatrix;
  uniform mat3 uWorldTransformMatrix;
  uniform mat3 uTransformMatrix;
`;

const vertexPosition = `
  vec3 position = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix * vec3(aPosition, 1.0);
  gl_Position = vec4(position.xy, 0.0, 1.0);
`;

// Animated character and weapon layers use Pixi color and opacity.
const opacityVertex = `
#ifdef VECTOR_OPACITY
  uniform vec4 uColor;
  uniform vec4 uWorldColorAlpha;
  out mediump vec4 vTint;
#endif
`;
const opacitySample = `
#ifdef VECTOR_OPACITY
    vTint = uColor * uWorldColorAlpha;
#endif
`;
const opacityFragment = `
#ifdef VECTOR_OPACITY
  in mediump vec4 vTint;
#else
  #define vTint vec4(1.0)
#endif
`;
const withOpacity = (source: string, enabled: boolean) => enabled ? '#define VECTOR_OPACITY\n' + source : source;

const colorVertex = `
  ${vertexHeader}
  in vec4 aColor;
  out mediump vec4 vColor;
  ${opacityVertex}
  void main() {
    ${vertexPosition}
    vColor = aColor;
    ${opacitySample}
  }
`;

const colorFragment = `
  in mediump vec4 vColor;
  ${opacityFragment}
  out vec4 finalColor;
  void main() {
    finalColor = vec4(vColor.rgb * vColor.a, vColor.a) * vTint;
  }
`;

const radialVertex = `
  ${vertexHeader}
  in vec2 aGradientPosition;
  out mediump vec2 vGradientPosition;
  ${opacityVertex}
  void main() {
    ${vertexPosition}
    vGradientPosition = aGradientPosition;
    ${opacitySample}
  }
`;

const radialFragment = `
  in mediump vec2 vGradientPosition;
  uniform vec4 uFirstColor;
  uniform vec4 uMiddleColor;
  uniform vec4 uLastColor;
  uniform vec4 uOffsets;
  ${opacityFragment}
  out vec4 finalColor;
  void main() {
    float t = length(vGradientPosition);
    vec4 color = t < uOffsets.y
      ? mix(uFirstColor, uMiddleColor, clamp((t - uOffsets.x) / (uOffsets.y - uOffsets.x), 0.0, 1.0))
      : mix(uMiddleColor, uLastColor, clamp((t - uOffsets.y) / (uOffsets.z - uOffsets.y), 0.0, 1.0));
    finalColor = vec4(color.rgb * color.a, color.a) * vTint;
  }
`;

function radialShader(uniforms: Float32Array, opacity: boolean) {
  return Shader.from({
    gl: { vertex: withOpacity(radialVertex, opacity), fragment: withOpacity(radialFragment, opacity), name: 'svg-radial' },
    resources: {
      gradientUniforms: {
        uFirstColor: { type: 'vec4<f32>', value: uniforms.subarray(0, 4) },
        uMiddleColor: { type: 'vec4<f32>', value: uniforms.subarray(4, 8) },
        uLastColor: { type: 'vec4<f32>', value: uniforms.subarray(8, 12) },
        uOffsets: { type: 'vec4<f32>', value: uniforms.subarray(12, 16) },
      },
    },
  });
}

function readVectorBatch(view: DataView, start: number) {
  const vertexCount = view.getUint32(start, true);
  const indexCount = view.getUint32(start + 4, true);
  const paintMode = view.getUint32(start + 8, true);
  if (paintMode > 1 || indexCount % 3 !== 0) throw Error('Некорректный векторный слой.');
  let offset = start + 12;
  const uniforms = paintMode ? new Float32Array(view.buffer, offset, 16) : undefined;
  if (uniforms) offset += uniforms.byteLength;
  const positions = new Float32Array(view.buffer, offset, vertexCount * 2);
  offset += positions.byteLength;
  const paint = uniforms ? new Float32Array(view.buffer, offset, vertexCount * 2)
    : new Uint8Array(view.buffer, offset, vertexCount * 4);
  offset += paint.byteLength;
  const indices = new Uint16Array(view.buffer, offset, indexCount);
  offset += Math.ceil(indexCount / 2) * 4;
  return { uniforms, positions, paint, indices, offset };
}

export function validateVectorLayer(data: ArrayBuffer, start = 0, end = data.byteLength,
  dimensions?: { width: number; height: number }) {
  const view = new DataView(data);
  const width = view.getUint32(start, true);
  const height = view.getUint32(start + 4, true);
  const count = view.getUint32(start + 8, true);
  if (dimensions && (width !== dimensions.width || height !== dimensions.height)) {
    throw Error('Размеры векторных слоёв карты различаются.');
  }
  let offset = start + 12;
  if (!width || !height || offset > end || end > data.byteLength) throw Error('Некорректный векторный слой.');
  for (let i = 0; i < count; i++) {
    const batch = readVectorBatch(view, offset);
    offset = batch.offset;
    if (offset > end || !batch.positions.every(Number.isFinite) ||
        (batch.uniforms && (!batch.uniforms.every(Number.isFinite) || !batch.paint.every(Number.isFinite))) ||
        batch.indices.some(index => index >= batch.positions.length / 2)) {
      throw Error('Некорректная геометрия векторного слоя.');
    }
  }
  if (offset !== end) throw Error('Некорректный размер векторного слоя.');
}

export function decodeVectorLayer(data: ArrayBuffer, byteOffset = 0, opacity = false) {
  const view = new DataView(data);
  const width = view.getUint32(byteOffset, true);
  const height = view.getUint32(byteOffset + 4, true);
  const batchCount = view.getUint32(byteOffset + 8, true);
  const batches: { geometry: Geometry; shader: Shader }[] = [];
  const colorShader = Shader.from({ gl: { vertex: withOpacity(colorVertex, opacity), fragment: withOpacity(colorFragment, opacity), name: 'svg-color' } });

  function dispose() {
    for (const { geometry, shader } of batches) {
      geometry.destroy(true);
      if (shader !== colorShader) shader.destroy();
    }
    colorShader.destroy();
  }

  try {
    let offset = byteOffset + 12;
    for (let i = 0; i < batchCount; i++) {
      const { uniforms, positions, paint, indices, offset: nextOffset } = readVectorBatch(view, offset);
      offset = nextOffset;

      const geometry = new Geometry({
        attributes: {
          aPosition: {
            buffer: new Buffer({ data: positions, usage: BufferUsage.VERTEX | BufferUsage.STATIC }),
            format: 'float32x2',
          },
          [uniforms ? 'aGradientPosition' : 'aColor']: {
            buffer: new Buffer({ data: paint, usage: BufferUsage.VERTEX | BufferUsage.STATIC }),
            format: uniforms ? 'float32x2' : 'unorm8x4',
          },
        },
        indexBuffer: new Buffer({ data: indices, usage: BufferUsage.INDEX | BufferUsage.STATIC }),
      });
      try {
        const shader = uniforms ? radialShader(uniforms, opacity) : colorShader;
        batches.push({ geometry, shader });
      } catch (error) {
        geometry.destroy(true);
        throw error;
      }
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    width, height,
    instantiate(label: string) {
      const layer = new Container({ label, eventMode: 'none' });
      for (const batch of batches) layer.addChild(new Mesh({ ...batch, eventMode: 'none' }));
      return layer;
    },
    dispose,
  };
}

export function createColorMesh(positions: Float32Array, colors: Uint8Array, indices: Uint16Array) {
  const geometry = new Geometry({
    attributes: {
      aPosition: {
        buffer: new Buffer({ data: positions, usage: BufferUsage.VERTEX | BufferUsage.STATIC }),
        format: 'float32x2',
      },
      aColor: {
        buffer: new Buffer({ data: colors, usage: BufferUsage.VERTEX | BufferUsage.STATIC }),
        format: 'unorm8x4',
      },
    },
    indexBuffer: new Buffer({ data: indices, usage: BufferUsage.INDEX | BufferUsage.STATIC }),
  });
  const shader = Shader.from({ gl: { vertex: colorVertex, fragment: colorFragment, name: 'svg-color' } });
  return { mesh: new Mesh({ geometry, shader, eventMode: 'none' }), dispose() {
    geometry.destroy(true);
    shader.destroy();
  } };
}

const stencilVertex = `
  ${vertexHeader}
  void main() { ${vertexPosition} }
`;

const stencilFragment = `
  out vec4 finalColor;
  void main() { finalColor = vec4(1.0); }
`;

export function createStencilMesh(positions: number[], indices: number[]) {
  const indexData = positions.length / 2 < 65_536 ? new Uint16Array(indices) : new Uint32Array(indices);
  const geometry = new Geometry({
    attributes: { aPosition: {
      buffer: new Buffer({ data: new Float32Array(positions), usage: BufferUsage.VERTEX | BufferUsage.STATIC }),
      format: 'float32x2',
    } },
    indexBuffer: new Buffer({ data: indexData, usage: BufferUsage.INDEX | BufferUsage.STATIC }),
  });
  const shader = Shader.from({ gl: { vertex: stencilVertex, fragment: stencilFragment, name: 'terrain-stencil' } });
  return new Mesh({ geometry, shader, eventMode: 'none' });
}
