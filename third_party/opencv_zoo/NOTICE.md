# Face models from OpenCV Zoo

My Network finds and compares faces on the machine it runs on, with two models published in
[opencv/opencv_zoo](https://github.com/opencv/opencv_zoo). They are not part of this repository's
source code and are not modified. They are downloaded at the pinned commit below and checked by
SHA-256 (`src/server/face/models.ts`), either when the server starts with `MYNETWORK_FACE_MODELS=auto`
or when the Docker image is built, which then carries them.

Commit: `48b10fa505aeb51fbd127fc60a5c660040e823b7`

| File                                                                | Size (bytes) | SHA-256                                                            | Licence                                            |
| ------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------ | -------------------------------------------------- |
| `models/face_detection_yunet/face_detection_yunet_2023mar.onnx`     | 232589       | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | MIT, [LICENSE-YuNet.txt](LICENSE-YuNet.txt)        |
| `models/face_recognition_sface/face_recognition_sface_2021dec.onnx` | 38696353     | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` | Apache-2.0, [LICENSE-SFace.txt](LICENSE-SFace.txt) |

The licence texts in this folder are copied unchanged from `models/face_detection_yunet/LICENSE` and
`models/face_recognition_sface/LICENSE` of the same commit.
