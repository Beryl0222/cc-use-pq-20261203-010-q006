
# 林间灰度图像渐进压缩与复核工具

将离线相机灰度画格编码为可渐进读取的 CWV1 文件。原始有效掩码和重点区域在所有渐进层都可读取。完整编码可无损还原观测像素。有限额度按整个封装字节计算，像素误差与系数误差并不总是同向变化，建议使用质量命令核对关心的区域。

## 运行

需要 Node.js 22 或更新版本，以及锁文件中固定的编译依赖。

    npm ci
    npm run build
    npm start

构建后使用 node dist/src/cli.js 查看帮助或运行命令。测试与离线演示分别为 npm test 和 npm run acceptance。演示从一幅本地合成图开始，比较完整恢复、有限预算、截短预览和归档重新读取；随后演示两台增益不同的相机夜拍同一段树皮：绑定两版标定打包、成对复核、山脊区域在旧标定下无支持而新标定只覆盖一部分时建议如何变化，以及重新打开原保存版本复核结论逐字节一致。

## 图像与配置

图像 JSON 有 width、height、depth、pixels 和可选 regions。像素按行排列，有效值为 0 到位深上限，无观测为 null。每个重点区域是带 id、x、y、width、height、weight 的矩形。矩形从零开始，右侧和下侧不包含在范围内。多个区域可重叠，调度使用最高适用权重。子带支持范围的显示是保守估计。

- pack 写出归档，支持 levels、block、budget。预算至少须能保留画幅大小、区域和有效位图。没有预算时仍受 64 MiB 文件和数据段数量限制，请看返回的 lossless。
- decode 可用 packets 选择解码的前几个完整数据段。trim 把指定层另存完整可读取的文件。preview 裁剪由所选层还原的画格。
- inspect 和 spectrum 分别显示实际归档的段信息及原图子带统计。coverage 显示行列缺测区间和重点区域有效覆盖。
- quality 比较共同观测像素的误差。progress 检查递增的几个数据段边界。profiles 可用多套 levels 与 block 比较同一额度，每套配置另有 name。limits 提供 meanAbsoluteError、maxRegionError、gradientError。
- residual 给出超过阈值的局部误差区域。atlas 生成按小格计算的灰度误差图和对应的有效位图。没有共同像素的格只在掩码中标为缺测。
- import-pgm 支持 P2、P5 灰度图，可附黑白 PGM 掩码。export-pgm 保存灰度图和掩码为不同文件。灰度图里缺测用零占位，记得一起保留掩码。

## 标定与成对复核

不同增益或黑电平拍出的画格，存储数字不应直接相比。标定文件把每个灰度区间映射到可核对的物理亮度，并给出不确定程度：

    {"id":"cam-a","version":"v1","depth":10,"segments":[
      {"from":0,"to":15,"kind":"missing"},
      {"from":16,"to":900,"kind":"measured","brightness":[8,450],"uncertainty":1.2},
      {"from":901,"to":960,"kind":"estimated","brightness":[450,480]},
      {"from":961,"to":1023,"kind":"saturated","brightnessFloor":480}]}

段必须连续、不重叠并覆盖全部灰度。measured 段给出区间两端亮度和不确定度；estimated 只留估测区间；saturated 只剩饱和下限；missing 表示当时没有数据。cal-import 把标定存入本地标定库，按内容 SHA-256 寻址：同一 id@version 重复导入同样内容是幂等的，内容不同会被拒绝，因此更新标定只能新增版本，不会静默改变已确认画格的证据链。cal-list 和 cal-show 查询库内版本与原文。

- pack 加 --calibration ID:VERSION --store DIR 把标定绑定（编号、版本、摘要）写进封装头，inspect 可查；原始整数值照常无损保留。不带绑定的旧归档解码、比较方式完全不变。
- pair --left A.cwv --right B.cwv --store DIR 在物理亮度空间成对复核：两侧都有实测支持的点才进入共同误差，容差为两侧不确定度之和；只有单侧有支持的点按侧独立报告亮度统计和另一侧原因，不混入共同误差；两侧都无支持的点只按原因计数。insufficientEvidence 列出各侧被命中的估测、饱和、缺测区间及涉及的重点区域。verdict 为 compatible、discrepancy 或 insufficient-evidence。
- pair 的 --left-image/--right-image 可附原图，把实际压缩误差按标定折算成亮度计入容差；封装截断又未附原图时，对应点对记为 unbounded，判定不会假装证据充分。两幅都未绑定标定时 pair 退化为按存储灰度直接比较。
- pair --expect 既往报告.json 核对两次复核是否使用同一标定内容：标定不同会明确标出 calibrationChanged，既往报告文件本身不被改写。
- profiles 加 --calibration 后按标定考核重点区域：有效范围只部分落入重点区域时，未覆盖像素按约定区域容差计入加权损失并阻止通过，配置试算无法靠剔除困难点变成更好的推荐。

## 保存与批量复核

save、load、catalog、audit 通过一个本地目录管理图集，按 SHA-256 复用相同二进制数据。相同编号及说明可安全重试。不得在其他写入操作进行中运行 recover。该命令在原进程已退出且图集核对通过时清理遗留写入锁。

distribute 从图像数组读取 id、raster 及可选 weight，在共同额度下为不同画格选取已测量的数据段边界。返回的 offset 和 bytes 给出文件位置与长度。将这份输出和图像数据一起保存，之后用 extract 取出对应单幅。预算试算只评估公开返回的若干真实前缀，误差无法从无观测区域推断。
