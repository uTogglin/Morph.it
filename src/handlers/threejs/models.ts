import type { FileData, FileFormat } from "../../FormatHandler.ts";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { ColladaLoader } from "three/addons/loaders/ColladaLoader.js";
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js";
import { USDLoader } from "three/addons/loaders/USDLoader.js";
import { VRMLLoader } from "three/addons/loaders/VRMLLoader.js";
import { TDSLoader } from "three/addons/loaders/TDSLoader.js";
import { AMFLoader } from "three/addons/loaders/AMFLoader.js";
import { KMZLoader } from "three/addons/loaders/KMZLoader.js";
import { VOXLoader, buildMesh } from "three/addons/loaders/VOXLoader.js";
import { MD2Loader } from "three/addons/loaders/MD2Loader.js";
import { PCDLoader } from "three/addons/loaders/PCDLoader.js";
import { XYZLoader } from "three/addons/loaders/XYZLoader.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { OBJExporter } from "three/addons/exporters/OBJExporter.js";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { PLYExporter } from "three/addons/exporters/PLYExporter.js";
import { canvasToBytes } from "../../utils/canvas-to-bytes.ts";
import { changeExt, decode } from "../../utils/file-utils.ts";

function fromZUp(object: THREE.Object3D): THREE.Group {
  const group = new THREE.Group();
  group.rotation.x = -Math.PI / 2;
  group.add(object);
  return group;
}

function toPoints(geometry: THREE.BufferGeometry): THREE.Points {
  return new THREE.Points(
    geometry,
    new THREE.PointsMaterial({
      size: 2,
      sizeAttenuation: false,
      vertexColors: geometry.hasAttribute("color"),
    }),
  );
}

export class ModelConverter {
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 4096);
  private renderer = new THREE.WebGLRenderer();

  constructor() {
    this.renderer.setSize(960, 540, false);

    this.scene.background = new THREE.Color(0x424242);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.5));
    const light = new THREE.DirectionalLight(0xffffff, 2);
    light.position.set(1, 1, 1);
    this.camera.add(light);
    this.scene.add(this.camera);
  }

  async loadModel(bytes: Uint8Array, format: string) {
    const manager = new THREE.LoadingManager();
    manager.setURLModifier((url) =>
      url.startsWith("data:") || url.startsWith("blob:") ? url : "data:,",
    );

    const model = await this.parseModel(bytes, format, manager);

    const idle = new Promise<void>((resolve) => (manager.onLoad = () => resolve()));
    manager.itemStart("idle");
    manager.itemEnd("idle");
    await idle;

    // remove bad textures
    model.object.traverse((child) => {
      if (!(child instanceof THREE.Mesh || child instanceof THREE.Points)) return;
      for (const material of [child.material].flat()) {
        for (const [key, value] of Object.entries(material)) {
          if (value instanceof THREE.Texture && !value.image?.width)
            Reflect.set(material, key, null);
        }
      }
    });

    return model;
  }

  async parseModel(
    bytes: Uint8Array,
    format: string,
    manager: THREE.LoadingManager,
  ): Promise<{ object: THREE.Object3D; animations: THREE.AnimationClip[] }> {
    const buffer = bytes.slice().buffer;
    const meshMaterial = new THREE.MeshStandardMaterial({
      color: 0xb0b0b0,
      side: THREE.DoubleSide,
    });

    switch (format) {
      case "glb":
      case "gltf": {
        const gltf = await new GLTFLoader(manager).parseAsync(buffer, "");
        return { object: gltf.scene, animations: gltf.animations };
      }
      case "obj":
        return {
          object: new OBJLoader(manager).parse(new TextDecoder().decode(bytes)),
          animations: [],
        };
      case "stl": {
        const geometry = new STLLoader(manager).parse(buffer);
        if (geometry.hasAttribute("color")) meshMaterial.vertexColors = true;
        return { object: fromZUp(new THREE.Mesh(geometry, meshMaterial)), animations: [] };
      }
      case "ply": {
        const geometry = new PLYLoader(manager).parse(buffer);
        // It keeps "double" values as they are, but WebGL can't draw those
        for (const [name, { array, itemSize, normalized }] of Object.entries(geometry.attributes)) {
          if ((array as ArrayLike<number>) instanceof Float64Array)
            geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(array), itemSize, normalized));
        }
        const hasColors = geometry.hasAttribute("color");
        if (!geometry.index) {
          return { object: toPoints(geometry), animations: [] };
        }
        if (!geometry.hasAttribute("normal")) geometry.computeVertexNormals();
        meshMaterial.vertexColors = hasColors;
        return { object: new THREE.Mesh(geometry, meshMaterial), animations: [] };
      }
      case "fbx": {
        const group = new FBXLoader(manager).parse(buffer, "");
        return { object: group, animations: group.animations };
      }
      case "dae": {
        const collada = new ColladaLoader(manager).parse(decode(bytes), "");
        if (!collada) throw new Error("Failed to parse COLLADA file.");
        return { object: collada.scene, animations: collada.scene.animations };
      }
      case "3mf": {
        // 3mf is z-up, three is y-up
        const group = new ThreeMFLoader(manager).parse(buffer);
        group.rotation.x = -Math.PI / 2;
        return { object: group, animations: [] };
      }
      case "usdz":
      case "usda":
      case "usdc":
      case "usd": {
        // The loader only takes the text form as a string
        const isUsdText = decode(bytes.subarray(0, 5)) === "#usda";
        const group = new USDLoader(manager).parse(isUsdText ? decode(bytes) : buffer);
        return { object: group, animations: group.animations };
      }
      case "vrml": {
        const scene = new VRMLLoader(manager).parse(decode(bytes), "");
        const skies: THREE.Object3D[] = [];
        scene.traverse((child) => {
          if (child.renderOrder === -Infinity) skies.push(child);
        });
        for (const sky of skies) sky.removeFromParent();
        return { object: scene, animations: [] };
      }
      case "3ds": {
        const group = new TDSLoader(manager).parse(buffer, "");
        return { object: fromZUp(group), animations: [] };
      }
      case "amf": {
        const group = new AMFLoader(manager).parse(buffer);
        return { object: fromZUp(group), animations: [] };
      }
      case "kmz": {
        const { scene } = new KMZLoader(manager).parse(buffer);
        if (!scene.children.length) throw new Error("This KMZ file has no 3D model in it.");
        return { object: scene, animations: [] };
      }
      case "vox": {
        const model = new VOXLoader(manager).parse(buffer);
        if (!model) throw new Error("Invalid VOX file.");
        // Older files have no scene graph, only the voxel chunks
        const object = model.scene ?? new THREE.Group();
        if (!model.scene) for (const chunk of model.chunks) object.add(buildMesh(chunk));
        return { object, animations: [] };
      }
      case "md2": {
        const geometry = new MD2Loader(manager).parse(buffer);
        return { object: new THREE.Mesh(geometry, meshMaterial), animations: [] };
      }
      case "pcd": {
        const points = new PCDLoader(manager).parse(buffer);
        return { object: toPoints(points.geometry), animations: [] };
      }
      case "xyz": {
        const geometry = new XYZLoader(manager).parse(decode(bytes), () => {});
        if (!(geometry instanceof THREE.BufferGeometry)) throw new Error("Invalid XYZ file.");
        return { object: toPoints(geometry), animations: [] };
      }
      default:
        throw new TypeError(`Unsupported input format: ${format}`);
    }
  }

  async exportModel(
    object: THREE.Object3D,
    animations: THREE.AnimationClip[],
    format: string,
  ): Promise<Uint8Array> {
    object.updateMatrixWorld(true);

    switch (format) {
      case "glb": {
        const result = await new GLTFExporter().parseAsync(object, { binary: true, animations });
        if (!(result instanceof ArrayBuffer)) throw new Error("GLTFExporter didn't produce a GLB.");
        return new Uint8Array(result);
      }
      case "obj":
        return new TextEncoder().encode(new OBJExporter().parse(object));
      case "stl": {
        // back to z-up
        const group = new THREE.Group();
        group.rotation.x = Math.PI / 2;
        group.add(object);
        group.updateMatrixWorld(true);
        const result = new STLExporter().parse(group, { binary: true });
        group.remove(object);
        if (result.byteLength <= 84)
          throw new Error("STL needs surfaces, and this model has none.");
        return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
      }
      case "ply": {
        const result = await new Promise<ArrayBuffer>((resolve, reject) => {
          const sync = new PLYExporter().parse(object, (data) => resolve(data), { binary: true });
          if (sync === null) reject(new Error("PLYExporter couldn't export this model."));
        });
        return new Uint8Array(result);
      }
      default:
        throw new TypeError(`Unsupported output format: ${format}`);
    }
  }

  async render(
    object: THREE.Object3D,
    mime: string,
  ): Promise<Uint8Array> {
    this.scene.add(object);
    object.updateMatrixWorld(true);

    const sphere = new THREE.Box3().setFromObject(object).getBoundingSphere(new THREE.Sphere());
    const radius = sphere.radius || 1;
    // fit the narrower of the two fields of view
    const halfFov = Math.atan(
      Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * Math.min(1, this.camera.aspect),
    );
    const distance = radius / Math.sin(halfFov);
    this.camera.position
      .copy(sphere.center)
      .add(new THREE.Vector3(1, 0.8, 1.5).normalize().multiplyScalar(distance));
    this.camera.near = distance / 100;
    this.camera.far = distance * 100;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(sphere.center);

    this.renderer.render(this.scene, this.camera);
    this.scene.remove(object);

    return canvasToBytes(this.renderer.domElement, mime);
  }

  async convert(file: FileData, inputFormat: FileFormat, outputFormat: FileFormat): Promise<FileData> {
    const { object, animations } = await this.loadModel(file.bytes, inputFormat.internal);
    if (new THREE.Box3().setFromObject(object).isEmpty()) throw new Error("No 3D geometry found in this file.");
    const bytes = ["png", "jpeg", "webp"].includes(outputFormat.internal)
      ? await this.render(object, outputFormat.mime)
      : await this.exportModel(object, animations, outputFormat.internal);
    return { name: changeExt(file.name, outputFormat.extension), bytes };
  }
}
