import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";

/** 3D models: renders them to a picture or saves them in another model format */
class threejsHandler implements FormatHandler {

  public name: string = "threejs";
  public supportedFormats: FileFormat[] = [
    CommonFormats.GLB.builder("glb").allowFrom().allowTo(),
    CommonFormats.GLTF.builder("gltf").allowFrom(),
    CommonFormats.OBJ.builder("obj").allowFrom().allowTo(),
    CommonFormats.STL.builder("stl").allowFrom().allowTo(),
    CommonFormats.PLY.builder("ply").allowFrom().allowTo(),
    CommonFormats.FBX.builder("fbx").allowFrom(),
    CommonFormats.DAE.builder("dae").allowFrom(),
    CommonFormats.THREEMF.builder("3mf").allowFrom(),
    CommonFormats.USDZ.builder("usdz").allowFrom(),
    CommonFormats.USDA.builder("usda").allowFrom(),
    CommonFormats.USDC.builder("usdc").allowFrom(),
    CommonFormats.USD.builder("usd").allowFrom(),
    CommonFormats.VRML.builder("vrml").allowFrom(),
    CommonFormats.THREEDS.builder("3ds").allowFrom(),
    CommonFormats.AMF.builder("amf").allowFrom(),
    CommonFormats.KMZ.builder("kmz").allowFrom(),
    CommonFormats.VOX.builder("vox").allowFrom(),
    CommonFormats.MD2.builder("md2").allowFrom(),
    CommonFormats.PCD.builder("pcd").allowFrom(),
    CommonFormats.XYZ.builder("xyz").allowFrom(),
    CommonFormats.PNG.supported("png", false, true),
    CommonFormats.JPEG.supported("jpeg", false, true),
    CommonFormats.WEBP.supported("webp", false, true)
  ];
  public ready: boolean = false;

  // three.js and its loaders are large, so they load with the first conversion
  private converter?: import("./threejs/models.ts").ModelConverter;

  async init () {
    const { ModelConverter } = await import("./threejs/models.ts");
    this.converter = new ModelConverter();
    this.ready = true;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    if (!this.converter) throw new Error("Handler not initialized.");
    const outputFiles: FileData[] = [];
    for (const file of inputFiles) {
      outputFiles.push(await this.converter.convert(file, inputFormat, outputFormat));
    }
    return outputFiles;
  }

}

export default threejsHandler;
