> 面向第三方系统对接知识库服务的接口说明。所有接口经人工智能服务平台统一网关入口暴露,第三方只需关注本文档约定的鉴权与业务接口,无需感知后端实现细节。
>

---

## 目录
+ [基础约定](#基础约定)
+ [统一响应结构](#统一响应结构)
+ [通用数据结构](#通用数据结构)
+ [鉴权与访问控制](#鉴权与访问控制)
+ [通用中转机制(func_uri)](#通用中转机制func_uri)
+ [1. 鉴权](#1-鉴权)
+ [2. 知识库(用户端)](#2-知识库用户端)
+ [3. 知识库文件](#3-知识库文件)
+ [4. 文件](#4-文件)
+ [5. 问答](#5-问答)
+ [6. 流式问答(SSE)](#6-流式问答sse)
+ [7. 搜索](#7-搜索)
+ [8. QA 萃取](#8-qa-萃取)
+ [9. 知识库(管理后台)](#9-知识库管理后台)
+ [10. 组织](#10-组织)
+ [错误码](#错误码)

---

## 基础约定
| 项 | 值 |
| --- | --- |
| 网关入口 | `http://{gateway-host}/api/kb-api` |
| 请求体格式 | `application/json`(文件上传为 `multipart/form-data`) |
| 字符集 | UTF-8 |
| 时间格式 | `yyyy-MM-dd HH:mm:ss`(GMT+8) |
| 分页参数 | `page`(页码,从 0 开始)、`size`(每页条数) |


> 下文所有路径均以网关入口 `/api/kb-api` 为前缀,示例中简写为 `/kb-api/...`。
>

---

## 统一响应结构
接口返回分两类,第三方需据结构区分:

### 1. 网关响应 `CommonResult`
鉴权接口、停止问答、以及**网关校验失败**(func_uri 缺失/越权/未配白名单/无 kbId 等)时返回:

```json
{
  "code": 0,
  "data": null,
  "msg": ""
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `code` | int | `0` 成功;非 `0` 为网关错误码(见[错误码](#错误码),形如 `1010xxxx`) |
| `data` | object | 业务数据,错误时为 `null` |
| `msg` | string | 描述/错误信息 |


### 2. 业务响应 `Resp`
`kb_common_api` / `kb_admin_api` 校验通过后,**返回知识库服务业务响应**:

```json
{
  "data": {},
  "code": 0,
  "desc": "",
  "sid": "请求追踪ID"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `data` | object | 业务数据,`code != 0` 时为 `null` |
| `code` | int | `0` 成功,非 `0` 为业务错误码 |
| `desc` | string | 描述/错误信息 |
| `sid` | string | 请求追踪 ID |


> 区分方法:业务响应含 `sid`/`desc` 字段;网关错误响应含 `msg` 字段、`code` 形如 `1010xxxx`。
>

### 3. SSE 事件流
流式问答(`/v1/chat/create`)返回 `text/event-stream`,不走上述包装,详见 [6. 流式问答](#6-流式问答sse)。

---

## 通用数据结构
### Resp / CommonResult
见[统一响应结构](#统一响应结构)。

### PageDto(分页)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `data` | array | 当前页数据 |
| `total` | long | 总记录数 |
| `pageSize` | int | 每页条数 |
| `currentPage` | int | 当前页码(从 1 开始) |
| `hasNextPage` | boolean | 是否有下一页 |


### KBInfoDto(知识库详情)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 知识库 ID |
| `name` | string | 名称 |
| `description` | string | 描述 |
| `createTime` | date | 创建时间 |
| `kbType` | enum | 类型(个人/公开) |
| `role` | enum | 当前用户角色 |
| `status` | enum | 状态(启用/禁用) |
| `organizationId` | long | 挂载组织 ID |
| `organizationName` | string | 挂载组织名 |
| `creatorUid` | long | 创建者 ID |
| `creatorName` | string | 创建者名 |
| `kbFiles` | array | 知识库文件 |


### KBFileInfoDto(文件树节点)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 节点 ID |
| `fileId` | string | 文件 ID |
| `name` | string | 名称 |
| `createTime` | date | 创建时间 |
| `fileType` | enum | 节点类型(文件/目录) |
| `fileStatus` | enum | 文件状态 |
| `extension` | enum | 扩展名 |
| `parseType` | enum | 解析类型 AUTO/OCR/TEXT |
| `parentId` | long | 父节点 ID |
| `children` | array | 子节点 |
| `kbId` | long | 知识库 ID |
| `sort` | int | 排序号 |


### FileInfoDto(文件信息)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `fileId` | string | 文件 ID |
| `fileName` | string | 文件名 |
| `createTime` | date | 上传时间 |
| `fileStatus` | enum | 文件状态 |
| `extension` | enum | 扩展名 |
| `parseType` | enum | 解析类型 |
| `summary` | string | 概述 |
| `keyPoint` | string | 要点 |
| `keywords` | array | 关键词 |
| `uploadUserName` | string | 上传者 |


### HitTestRespDto(命中测试结果)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `chunks` | array | 文件分块命中 |
| `qaPairs` | array | 问答对命中 |


Item:`content`/`question`/`answer`(string)、`score`(float)、`fileId`/`fileName`(string)、`index`(int)。

### ChatRequestDto(问答请求体)
| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbIds` | array | 是 | 知识库范围(网关强制非空且在白名单内) |
| `message` | array | 是 | 消息列表(非空) |
| `chatId` | long | 否 | 聊天 ID(多轮对话时传) |
| `files` | array | 否 | 文件范围 |
| `mode` | enum | 否 | 问答模式 |
| `llmVersion` | string | 否 | 模型版本 |
| `reasonIncluded` | boolean | 否 | 是否包含推理(默认 false) |
| `saveChatHistory` | boolean | 否 | 是否保存历史(默认 true) |


ChatMessageDto:`role`(string,默认 `user`)、`content`(string)。  
FileInKb:`fileId`(string)、`kbId`(long)。

### KbFilePathDto(文件路径)
`id`(long)、`type`(enum,节点类型)、`name`(string)。

### FileExpiryItemDto(有效期条目)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `nodeId` | long | 节点主键 |
| `fileId` | string | 文件 ID |
| `fileName` | string | 文件名 |
| `extension` | string | 扩展名 |
| `createTime` | date | 创建时间 |
| `expireTime` | date | 过期时间,`null` 表示永久 |
| `expired` | boolean | 是否已过期 |


### ModifyRepoFileRespDto(批量操作结果)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `failedList` | array | 失败的文件 ID |


### AdminListKbResp(管理端知识库列表项)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 知识库 ID |
| `name` | string | 名称 |
| `fileCount` | long | 文件数 |
| `createTime` | date | 创建时间 |
| `updateTime` | date | 更新时间 |
| `kbStatus` | enum | 状态 |
| `isPrivate` | boolean | 是否个人 |
| `organizationId` | long | 所属组织 ID |
| `organizationName` | string | 所属组织名 |
| `creatorUid` | long | 创建者 ID |
| `creatorName` | string | 创建者名 |


### AdminKbInfoResp(管理端知识库详情)
在 AdminListKbResp 基础上增加:`description`(string)、`maintainers`(array)、`sharers`(array)。 KbUser:`userId`(long)、`userName`(string)。

### OrganizationDto(组织)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 组织 ID |
| `organizationName` | string | 组织名称 |
| `parentId` | long | 上级组织 ID |
| `parentName` | string | 上级组织名 |
| `directMemberCount` | int | 直属成员数 |
| `totalMemberCount` | int | 总成员数(含子组织) |


### UserDto(用户)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 用户 ID |
| `userName` | string | 用户名 |
| `phone` | string | 手机号 |
| `email` | string | 邮箱 |
| `isAdmin` | boolean | 是否管理员 |
| `organization` | object | 所属组织(id、organizationName) |


### UserOfOrganizationDto(组织内用户)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | long | 用户 ID |
| `userName` | string | 用户名 |
| `phone` | string | 手机号 |
| `email` | string | 邮箱 |
| `userSource` | string | 类别(LOCAL/SSO) |
| `isAdmin` | boolean | 是否超管 |
| `organizationId` | long | 组织 ID |
| `organizationName` | string | 组织名 |


### FileSplitPreviewRespDto(切分预览)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | enum | 预览状态(PROCESSING 时 chunks 为空,需轮询) |
| `chunks` | array | 切分片段(fileId、chunkIndex、content、pageIndex) |


### FileOcrResult(版式结果)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `totalPage` | long | 总页数 |
| `layout` | object | 版面结果 |


### LayoutFilePreviewDto(PPT 预览页)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `url` | string | 图片地址 |
| `note` | string | PPT 备注 |
| `pageNo` | int | 页号 |
| `fileId` | string | 文件 ID |
| `width` | int | 宽度 |
| `height` | int | 高度 |


### ExtractTaskStatus(萃取任务状态)
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `taskId` | string | 任务 ID |
| `kbId` | long | 知识库 ID |
| `fileId` | string | 文件 ID |
| `status` | enum | 状态 |
| `progress` | float | 进度 |
| `fileName` | string | 文件名 |


---

## 鉴权与访问控制
### 鉴权流程
1. 第三方持 **clientId + clientSecret** 调 `[POST /kb-api/auth/token](#post-kb-api-auth-token-换取访问令牌)` 换取 `access_token`。
2. 后续业务请求带 `Authorization: Bearer {access_token}`。
3. token 过期前调 `[POST /kb-api/auth/refresh-token](#post-kb-api-auth-refresh-token-刷新访问令牌)` 刷新,或调 `[DELETE /kb-api/auth/token](#delete-kb-api-auth-token-销毁访问令牌)` 销毁。

### 知识库访问范围
应用可访问的知识库由配置决定(运营在应用管理中为每个应用配置可访问的知识库 ID 列表)。调用接口时:

+ 请求携带的 `kbId`/`kbIds` 须在应用的授权范围内,越权将被拒绝(`1010001012`)。
+ `/v1/chat/create` 的 `kbIds` 必填且须在授权范围内,空数组/缺失将被拒绝。

---

## 通用中转机制(func_uri)
非流式业务接口通过两个统一入口转发,由请求头 `func_uri` 指定要调用的功能路径:

| 入口 | 用途 |
| --- | --- |
| `/kb-api/kb_common_api` | 用户态业务接口,func_uri 指定功能路径 |
| `/kb-api/kb_admin_api` | 管理类接口,func_uri 指定功能路径 |


调用方式:

+ 请求头加 `func_uri: {功能路径}`(如 `func_uri: /v1/kb/info`)。
+ 请求方法与该功能路径原始方法一致(GET/POST/PUT/DELETE)。
+ query 参数照常拼在 URL 上,body 参数放请求体,由知识库服务处理。
+ `func_uri` 指定的功能路径必须在网关已配置的中转范围内,否则拒绝(`1010001000`)。本文档列出当前已配置的全部中转接口,新增以网关配置为准。

> 下文每个接口标注其 `func_uri`(中转接口)或完整路径(固定端点)、请求方法、参数与响应。
>

---

## 1. 鉴权
鉴权接口前缀 `/kb-api/auth`,无需 Bearer token,但需 Basic Auth。

### `POST /kb-api/auth/token` 换取访问令牌
**请求头**

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `Authorization` | header | string | 是 | `Basic base64(clientId:clientSecret)` |
| `X-User-Name` | header | string | 是 | 最终用户名(用于身份映射) |


**响应**:`CommonResult<Map>`,`data` 为:

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `access_token` | string | 访问令牌 |
| `refresh_token` | string | 刷新令牌 |
| `token_type` | string | 固定 `Bearer` |
| `expires_in` | long | 有效期(秒) |


```json
{ "code": 0, "data": { "access_token": "...", "refresh_token": "...", "token_type": "Bearer", "expires_in": 1800 }, "msg": "" }
```

### `POST /kb-api/auth/refresh-token` 刷新访问令牌
**请求头**:`Authorization: Basic ...`(同上)。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `refresh_token` | query | string | 是 | 刷新令牌 |


**响应**:同 `token` 接口(返回新的 access/refresh token)。

### `DELETE /kb-api/auth/token` 销毁访问令牌
**请求头**:`Authorization: Basic ...`(同上)。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `access_token` | query | string | 是 | 待销毁的访问令牌 |


**响应**:`CommonResult<Boolean>`。

---

## 2. 知识库(用户端)
入口 `POST /kb-api/kb_common_api`。func_uri 见各接口。

### `POST /v1/kb/validate` 状态与读权限校验
**func_uri**:`/v1/kb/validate`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbId` | long | 是 | 知识库 ID |


**响应**:`Resp<Void>`(无权限时业务错误)。

### `POST /v1/kb/hit-test` 命中测试
**func_uri**:`/v1/kb/hit-test`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbId` | long | 是 | 知识库 ID |
| `query` | string | 是 | 检索内容(非空) |


**响应**:`Resp<HitTestRespDto>`。

### `GET /v1/kb/info` 知识库详情
**func_uri**:`/v1/kb/info`

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |


**响应**:`Resp<KBInfoDto>`。

### `GET /v1/kb/list` 知识库列表
**func_uri**:`/v1/kb/list`

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `query` | query | string | 否 | 名称关键字 |
| `kbType` | query | enum | 否 | 类型(个人/公开) |
| `page` | query | int | 否 | 页码(从 0 开始) |
| `size` | query | int | 否 | 每页条数 |


**响应**:`Resp<PageDto<KBInfoDto>>`。

---

## 3. 知识库文件
入口 `POST /kb-api/kb_common_api`。

### `PUT /v1/kb/file/newDir` 新建分组
**func_uri**:`/v1/kb/file/newDir`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `parentDirId` | query | long | 否 | 父目录 ID(默认根目录) |
| `dirName` | query | string | 是 | 目录名(≤100,非空) |


**响应**:`Resp<KBFileInfoDto>`。

### `DELETE /v1/kb/file/delete` 删除文件/目录
**func_uri**:`/v1/kb/file/delete`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `fileNodeId` | query | set | 是 | 文件/目录主键 ID |


**响应**:`Resp<ModifyRepoFileRespDto>`。

### `POST /v1/kb/file/rename` 重命名文件/目录
**func_uri**:`/v1/kb/file/rename`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `fileNodeId` | query | long | 是 | 节点 ID |
| `newName` | query | string | 是 | 新名称 |


**响应**:`Resp<Void>`。

### `GET /v1/kb/file/resort` 文件排序
**func_uri**:`/v1/kb/file/resort`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `nodeId` | query | long | 是 | 节点 ID |
| `parentId` | query | long | 是 | 父节点 ID |
| `newSort` | query | int | 是 | 新排序号 |


**响应**:`Resp<Void>`。

### `GET /v1/kb/file/tree` 文件树
**func_uri**:`/v1/kb/file/tree`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `parentDirId` | query | long | 否 | 父目录 ID(默认根目录) |
| `query` | query | string | 否 | 查询关键字 |


**响应**:`Resp<List<KBFileInfoDto>>`。

### `GET /v1/kb/file/path` 文件路径
**func_uri**:`/v1/kb/file/path`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |
| `fileId` | query | string | 是 | 文件 ID |


**响应**:`Resp<List<KbFilePathDto>>`。

### `POST /v1/kb/file/expiry/list` 有效期列表
**func_uri**:`/v1/kb/file/expiry/list`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbId` | long | 是 | 知识库 ID |
| `fileName` | string | 否 | 名称模糊搜索 |
| `expiredOnly` | boolean | 否 | `null` 全部/`true` 已过期/`false` 未过期 |
| `pageNum` | int | 否 | 页码(默认 1) |
| `pageSize` | int | 否 | 每页(默认 20) |


**响应**:`Resp<PageDto<FileExpiryItemDto>>`。

### `PUT /v1/kb/file/expiry` 设置有效期
**func_uri**:`/v1/kb/file/expiry`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbId` | long | 是 | 知识库 ID |
| `fileId` | string | 是 | 文件 ID |
| `expireTime` | date | 是 | 到期日(允许过去时间触发立即过期) |


**响应**:`Resp<Void>`。

---

## 4. 文件
入口 `POST /kb-api/kb_common_api`。



### `POST /v1/file/upload` 上传文件
**func_uri**:`/v1/file/upload` · **Content-Type**:`multipart/form-data`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `file` | form | file | 是* | 上传文件 |
| `url` | query | string | 是* | 文件 URL(与 file 二选一) |
| `knowledgeBaseId` | query | long | 是 | 目标知识库 ID(后端用) |
| `fileType` | query | string | 否 | 文件类型,默认 `wiki` |
| `parseType` | query | enum | 否 | `AUTO`/`OCR`/`TEXT`,默认 `AUTO` |
| `targetParentId` | query | long | 否 | 目标目录 ID(默认根目录) |
| `chunkSize` | query | int | 否 | 分块大小 |


* `file` 与 `url` 至少传一个。

**响应**:`Resp<FileInfoDto>`。

### `GET /v1/file/info` 文件信息
**func_uri**:`/v1/file/info`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | set | 是 | 文件 ID 集合 |


**响应**:`Resp<List<FileInfoDto>>`。

### `GET /v1/file/status` 文件状态
**func_uri**:`/v1/file/status`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | list | 是 | 文件 ID 列表 |


**响应**:`Resp<List<FileInfoDto>>`。

### `GET /v1/file/chunk-list` 文件分块
**func_uri**:`/v1/file/chunk-list`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | string | 是 | 文件 ID |
| `needContent` | query | boolean | 否 | 是否需要分块内容(默认 true) |


**响应**:`Resp<?>`(分块列表)。

### `POST /v1/file/split/preview` 切分预览
**func_uri**:`/v1/file/split/preview`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileId` | string | 是 | 文件 ID |
| `kbId` | long | 是 | 知识库 ID |
| `parseType` | enum | 否 | 解析类型 |
| `chunkSize` | int | 否 | 分块大小 |


**响应**:`Resp<FileSplitPreviewRespDto>`。

### `POST /v1/file/split/apply` 应用切分配置
**func_uri**:`/v1/file/split/apply`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileId` | string | 是 | 文件 ID |
| `kbId` | long | 是 | 知识库 ID |
| `chunkSize` | int | 否 | 分块大小 |
| `numPerChunk` | int | 否 | 每段提取数 |


**响应**:`Resp<Void>`。

### `POST /v1/file/re-embedding` 重新向量化
**func_uri**:`/v1/file/re-embedding`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileId` | string | 是 | 文件 ID |


**响应**:`Resp<ModifyRepoFileRespDto>`。

### `GET /v1/file/pdfPath` PDF 路径
**func_uri**:`/v1/file/pdfPath`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | string | 是 | 文件 ID |


**响应**:`Resp<String>`(PDF 路径)。

### `POST /v1/file/summary/start` 发起概述任务
**func_uri**:`/v1/file/summary/start`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileId` | string | 是 | 文件 ID |


**响应**:`Resp<Void>`。

### `POST /v1/file/re-summary-file` 重新生成概述
**func_uri**:`/v1/file/re-summary-file` · 请求体/响应同 `summary/start`。

### `POST /v1/file/re-summary-key-point` 重新生成要点
**func_uri**:`/v1/file/re-summary-key-point` · 请求体/响应同 `summary/start`。

### `POST /v1/file/re-summary-keywords` 重新生成关键词
**func_uri**:`/v1/file/re-summary-keywords` · 请求体/响应同 `summary/start`。

### `GET /v1/file/status/delete` 文件删除状态
**func_uri**:`/v1/file/status/delete`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | string | 是 | 文件 ID |


**响应**:`Resp<Boolean>`。

### `POST /v1/file/click` 增加点击量
**func_uri**:`/v1/file/click`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileId` | string | 是 | 文件 ID |


**响应**:`Resp<Void>`。

### `GET /v1/file/layout` 版式(OCR 结果)
**func_uri**:`/v1/file/layout`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | string | 是 | 文件 ID |
| `page` | query | int | 否 | 页号(默认 0) |


**响应**:`Resp<FileOcrResult>`。

### `GET /v1/file/v1/file/pptPreview` PPT 预览
**func_uri**:`/v1/file/v1/file/pptPreview`(注意路径含双前缀,以此为准)

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileId` | query | string | 是 | 文件 ID |


**响应**:`Resp<List<LayoutFilePreviewDto>>`。

---

## 5. 问答
入口 `POST /kb-api/kb_common_api`。

### `POST /v1/chat/check-kb-source` 校验知识库文件
**func_uri**:`/v1/chat/check-kb-source`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbIds` | list | 是 | 知识库 ID 列表(须在白名单内) |


**响应**:`Resp<Boolean>`(是否存在可用文件)。

---

## 6. 流式问答(SSE)
专用端点(非 `kb_common_api`)。

### `POST /kb-api/v1/chat/create` 创建聊天(流式)
**请求头**:`Accept: text/event-stream`、`Content-Type: application/json`、`Authorization: Bearer {token}`

**请求体**:`ChatRequestDto`

```json
{
  "kbIds": [33],
  "message": [{ "role": "user", "content": "你的问题" }]
}
```

> `kbIds` 必填且须在白名单内;空数组/缺失/非数组将被拒绝。
>

**响应**:`text/event-stream` 事件流:

+ **首事件**:返回会话 ID,供停止问答使用。

```json
{ "kbSessionId": "8bbf201edd674b1a8f3bea864c18ddc0" }
```

+ **后续事件**:流式返回回答内容(含增量文本、推理过程、引用溯源等)。
+ **结束事件**:流式输出结束标记。

> 网关 SSE 超时 6 分钟。第三方需从首事件提取 `kbSessionId` 用于调用停止接口。
>

### `POST /kb-api/v1/chat/stop` 停止聊天
**请求头**:`Content-Type: application/json`、`Authorization: Bearer {token}`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbSessionId` | string | 是 | 创建聊天首事件返回的会话 ID |


```json
{ "kbSessionId": "8bbf201edd674b1a8f3bea864c18ddc0" }
```

**响应**:`CommonResult<Void>`。

> 请使用本专用端点停止问答,勿通过 `kb_common_api` 传递会话 ID。
>

---

## 7. 搜索
入口 `POST /kb-api/kb_common_api`。

### `POST /v1/search/file` 搜索文件
**func_uri**:`/v1/search/file`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 否 | 关键词 |
| `kbId` | long | 否 | 知识库 ID(在白名单内),不传则搜全部可读知识库 |
| `page` | int | 否 | 页码 |
| `size` | int | 否 | 每页 |


**响应**:`Resp<?>`(文档搜索结果)。

---

## 8. QA 萃取
入口 `POST /kb-api/kb_common_api`。

### `POST /v1/qa-extract/task/create` 萃取任务
**func_uri**:`/v1/qa-extract/task/create`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `fileIds` | query | set | 是 | 文件 ID |
| `chunkSize` | query | int | 否 | 分段大小(默认 2000) |
| `numPerChunk` | query | int | 否 | 每段提取数(默认 2) |
| `maxAnswerSize` | query | int | 否 | 答案字数限制 |
| `topics` | query | list | 否 | 萃取方向 |


**响应**:`Resp<List<String>>`(任务 ID 列表)。

---

## 9. 知识库(管理后台)
入口 `POST /kb-api/kb_admin_api`(管理类接口)。

### `POST /v2/admin/kb/list` 知识库列表
**func_uri**:`/v2/admin/kb/list`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `isPrivate` | boolean | 否 | 是否个人知识库,不传全部 |
| `orgId` | long | 否 | 公开知识库所属组织 |
| `name` | string | 否 | 名称 |
| `startTime` | date | 否 | 起始时间 |
| `endTime` | date | 否 | 结束时间 |
| `enabled` | boolean | 否 | 启用状态 |
| `page` | int | 否 | 页码(默认 1) |
| `size` | int | 否 | 每页(默认 10) |


**响应**:`Resp<PageDto<AdminListKbResp>>`。

### `GET /v2/admin/kb/info` 知识库详情
**func_uri**:`/v2/admin/kb/info`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `kbId` | query | long | 是 | 知识库 ID |


**响应**:`Resp<AdminKbInfoResp>`。

### `POST /v2/admin/kb/editKb` 编辑知识库
**func_uri**:`/v2/admin/kb/editKb`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | long | 是 | 知识库 ID |
| `name` | string | 是 | 名称(≤100) |
| `description` | string | 否 | 描述(≤200) |
| `orgId` | long | 否 | 组织 ID(公开必填) |
| `maintainerIds` | set | 否 | 维护者(公开必填非空) |
| `sharerIds` | set | 否 | 共享者 |


**响应**:`Resp<Void>`。

### `POST /v2/admin/kb/changeKbStatus` 启用/禁用知识库
**func_uri**:`/v2/admin/kb/changeKbStatus`

**请求体**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `kbId` | query | long | 是 |


> 按后端约定,`kbId` 亦可放 query。启用/禁用切换。
>

**响应**:`Resp<Void>`。

---

## 10. 组织
入口 `POST /kb-api/kb_admin_api`(管理类接口)。

### `GET /v2/organization/tree` 组织树
**func_uri**:`/v2/organization/tree`

**请求参数**:无

**响应**:`Resp<?>`(组织树)。

### `GET /v2/organization/info` 组织信息
**func_uri**:`/v2/organization/info`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `orgId` | query | long | 是 | 组织 ID(后端字段名为 `id`) |


**响应**:`Resp<OrganizationDto>`。

### `GET /v2/organization/user/list` 按组织获取用户列表
**func_uri**:`/v2/organization/user/list`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `orgId` | query | long | 是 | 组织 ID |
| `onlySelf` | query | boolean | 否 | 仅直属成员(默认 false) |
| `searchTerm` | query | string | 否 | 搜索词(用户名/手机/邮箱) |
| `page` | query | int | 是 | 页码 |
| `size` | query | int | 是 | 每页 |


**响应**:`Resp<PageDto<UserOfOrganizationDto>>`。

### `GET /v2/organization/user/info` 用户信息
**func_uri**:`/v2/organization/user/info`

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `userId` | query | long | 是 | 用户 ID |


**响应**:`Resp<UserDto>`。

---

## 错误码
### 网关错误码(CommonResult.code,形如 `1010xxxx`)
| code | 含义 |
| --- | --- |
| `1010002000` | 应用知识库权限配置不存在 |
| `1010002001` | 该 SSO 客户端 ID 的知识库权限已存在 |
| `1010002002` | 应用未配置知识库访问权限(未配白名单) |
| `1010001000` | 接口不在中转范围(func_uri 未配置) |
| `1010001003` | 知识库服务登录失败 |
| `1010001004` | 知识库服务响应超时,已主动断开 |
| `1010001005` | 客户端凭据无效 |
| `1010001006` | 用户无效或已禁用 |
| `1010001007` | 访问令牌无效或已过期 |
| `1010001008` | 缺少功能 URI(func_uri) |
| `1010001009` | 未配置管理类接口 admin 用户名 |
| `1010001010` | 令牌签发失败 |
| `1010001012` | 知识库 ID 不在允许访问范围 |


### 业务错误码(Resp.code)
业务响应中的 `code` 为后端业务码,`0` 表示成功,非 `0` 含义以后端返回的 `desc` 为准。

