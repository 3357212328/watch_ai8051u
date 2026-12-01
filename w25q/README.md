# W25Q 数据包（相册）

本目录的文件全部由 `node tools/w25q_bins.js` 生成，不要手改。

## 烧录地址

| 文件 | 大小 | 烧到 W25Q 的地址 |
|------|------|------------------|
| `watch_data.bin` | 24 KB | `0x000000`（整片，推荐） |
| `sector1_header.bin` | 4 KB | `0x001000`（只换图时） |
| `sector2_5_photos.bin` | 16 KB | `0x002000`（只换图时） |
| `sector0_settings.bin` | 4 KB | `0x000000`（可选，v2 出厂设置记录，20 B 有效） |

- `watch_data.bin` 是前 24 KB 的完整镜像：0 号扇区留空（固件运行中写设置记录）、
  1 号扇区放相册头、2~5 号扇区放 16 帧图片。一次写入即可。
- 只想换图片时，写 `sector1_header.bin` + `sector2_5_photos.bin` 两个文件即可，
  0 号扇区里的设置记录不会被碰。
- 烧录工具：STC-ISP 的「Flash 内容」页（选 W25Q 型号），或 CH341A / XTW100 等编程器。
  芯片必须先断电再夹/焊，烧完再上电。

## 换自己的图

1. 把图片转成 **128×64 单色 PBM**：ASCII `P1` 格式，`1` = 黑（不亮），`0` = 白（亮）。
   文件头两行示例：

   ```
   P1
   128 64
   0 0 0 1 1 0 ...        (共 8192 个 0/1，按行排列)
   ```

2. 也可以直接放 **1024 B 原始帧**（`.bin`）：就是 `OLED_DisplayBuf` 的布局，
   `byte[page * 128 + x]` 的 bit `(y & 7)`，1 = 亮点。

3. 把文件放进仓库根目录的 `w25q_src/`（支持 `.pbm` / `.bin`，最多 16 张，按文件名排序）。

4. 运行：

   ```
   node tools/w25q_bins.js
   ```

   没有 `w25q_src/` 或目录为空时，脚本会生成 4 张内置演示图，方便先验证硬件。

5. 重新烧录 `watch_data.bin`，进 More → Photos 查看。

## 校验

`manifest.txt` 列出每个槽的地址、CRC16 和来源文件名。固件读槽时会重算 CRC16-CCITT
（init `0xFFFF`，poly `0x1021`），不一致或整槽 `0xFF` 时显示 `SLOT EMPTY`，不会花屏。

固件侧的地址常量在 `watch_flash.h`（`W25_HDR_ADDR` / `W25_PHOTO_ADDR` /
`W25_PHOTO_SLOT` / `W25_PHOTO_MAX`），改布局时两处要一起改，`node tools/selftest.js`
会比对两边是否一致。
