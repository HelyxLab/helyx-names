// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title GL1Names
/// @notice Registro de nomes como NFTs (ERC-721) na GenesisL1 (EVM).
///         Preço por tamanho do nome, registro anual renovável, resolução nome -> endereço.
contract GL1Names is ERC721, Ownable2Step, ReentrancyGuard {
    using Strings for uint256;

    // ---------------------------------------------------------------- constantes
    uint256 public constant MIN_LENGTH = 1;
    uint256 public constant MAX_LENGTH = 63;
    uint256 public constant MAX_YEARS = 10; // limite por compra/renovação e de expiração total
    uint256 public constant YEAR = 365 days;
    uint256 public constant GRACE_PERIOD = 30 days; // só renovação, ninguém mais pode registrar
    uint256 public constant MIN_COMMITMENT_AGE = 1 minutes;
    uint256 public constant MAX_COMMITMENT_AGE = 1 days;
    // Reserva o hash após um reveal bem-sucedido para impedir que seja publicado novamente.
    uint256 private constant CONSUMED_COMMITMENT = type(uint256).max;

    // ---------------------------------------------------------------- estado
    struct PrimaryName {
        uint256 tokenId;
        bool selected;
    }

    string public tld;

    /// @notice preço por ano, em wei da moeda nativa (L1)
    uint256 public price3; // nomes de 3 letras
    uint256 public price4; // nomes de 4 letras
    uint256 public price5; // nomes de 5+ letras

    mapping(uint256 => string) private _names;
    mapping(uint256 => uint64) public expiries;
    mapping(uint256 => address) private _resolved;
    mapping(uint256 => uint256) public registrationVersions;
    mapping(address => mapping(bytes32 => uint256)) private _commitmentExpiries;

    uint256 public price1 = 100_000 ether;
    uint256 public price2 = 20_000 ether;
    uint256 public shortNamesReleaseAt; // zero enquanto não agendado
    mapping(address => PrimaryName) private _primaryNames;

    // ---------------------------------------------------------------- eventos
    event NameRegistered(uint256 indexed id, string name, address indexed owner, uint256 expires);
    event NameRenewed(uint256 indexed id, string name, uint256 expires);
    event AddrChanged(uint256 indexed id, address addr);
    event PricesChanged(uint256 price3, uint256 price4, uint256 price5);
    event ShortPricesChanged(uint256 price1, uint256 price2);
    event ShortNamesReleaseScheduled(uint256 openingTime);
    event NameCommitted(address indexed registrant, bytes32 indexed commitment, uint256 expires);
    event CommitmentCancelled(address indexed registrant, bytes32 indexed commitment);
    event PrimaryNameSet(address indexed account, uint256 indexed tokenId);
    event PrimaryNameCleared(address indexed account);

    // ---------------------------------------------------------------- erros
    error InvalidNamespace();
    error InvalidName();
    error InvalidDuration();
    error NameNotAvailable();
    error NameNotRenewable();
    error NameExpired();
    error NotAuthorized();
    error InsufficientPayment();
    error TransferFailed();
    error RenounceDisabled();
    error CommitmentAlreadyExists();
    error InvalidCommitment();
    error CommitmentTooNew();
    error CommitmentExpired();
    error RegistrationChanged();
    error InvalidPrice();
    error ShortNamesReserved();
    error ShortNameCommitmentBeforeRelease();
    error ShortNamesReleaseAlreadyScheduled();
    error InvalidShortNamesReleaseTime();
    error InvalidPrimaryName();

    constructor(string memory tld_, uint256 p3, uint256 p4, uint256 p5)
        ERC721("GenesisL1 Names", "GL1N")
        Ownable(msg.sender)
    {
        if (keccak256(bytes(tld_)) != keccak256(bytes("gl1"))) revert InvalidNamespace();
        _validatePrices(p3, p4, p5);
        tld = tld_;
        price3 = p3;
        price4 = p4;
        price5 = p5;
        emit PricesChanged(p3, p4, p5);
        emit ShortPricesChanged(price1, price2);
    }

    // ---------------------------------------------------------------- consultas
    /// @notice id do NFT de um nome (hash keccak256 do nome em minúsculas, sem o TLD)
    function idOf(string memory name) public pure returns (uint256) {
        return uint256(keccak256(bytes(name)));
    }

    /// @notice sintaxe válida? (a-z, 0-9 e hífen; 1 a 63 caracteres; sem hífen no início/fim)
    function isValid(string calldata name) external pure returns (bool) {
        return _check(bytes(name));
    }

    /// @notice o nome pode ser registrado agora?
    function available(string calldata name) external view returns (bool) {
        return _check(bytes(name)) && (bytes(name).length >= 3 || _shortNamesOpen(shortNamesReleaseAt))
            && _isAvailable(idOf(name));
    }

    /// @notice preço total em wei para registrar/renovar `name` por `numYears` anos
    function rentPrice(string calldata name, uint256 numYears) external view returns (uint256) {
        _validateDuration(numYears);
        return _price(_validate(name), numYears);
    }

    /// @notice endereço para o qual o nome aponta (0x0 se não existe ou expirou)
    function resolve(string calldata name) external view returns (address) {
        return _resolveId(idOf(name));
    }

    /// @notice Returns the account's active primary .gl1 name, or an empty string.
    function reverseResolve(address account) external view returns (string memory fullName) {
        if (account == address(0)) return "";
        PrimaryName storage primary = _primaryNames[account];
        if (!primary.selected || _resolveId(primary.tokenId) != account) return "";
        return string.concat(_names[primary.tokenId], ".", tld);
    }

    /// @notice Selects an active name that resolves to the caller. Use a bare label.
    function setPrimaryName(string calldata label) external {
        _validate(label);
        uint256 id = idOf(label);
        address resolved = _resolveId(id);
        if (resolved == address(0) || resolved != msg.sender) revert InvalidPrimaryName();
        _primaryNames[msg.sender] = PrimaryName({tokenId: id, selected: true});
        emit PrimaryNameSet(msg.sender, id);
    }

    /// @notice Clears the caller's selection, including an expired selection.
    function clearPrimaryName() external {
        delete _primaryNames[msg.sender];
        emit PrimaryNameCleared(msg.sender);
    }

    function nameOf(uint256 id) external view returns (string memory) {
        _requireOwned(id);
        return _names[id];
    }

    function tokenURI(uint256 id) public view override returns (string memory) {
        _requireOwned(id);
        bytes memory json = abi.encodePacked(
            '{"name":"', _names[id], ".", tld,
            '","description":"GenesisL1 name","attributes":[{"trait_type":"expires","display_type":"date","value":',
            uint256(expiries[id]).toString(),
            "}]}"
        );
        return string.concat("data:application/json;base64,", Base64.encode(json));
    }

    // ---------------------------------------------------------------- registro
    /// @notice Calcule localmente com um segredo aleatório novo. Mantenha o segredo privado até o registro.
    function makeCommitment(address registrant, string calldata name, uint256 numYears, bytes32 secret)
        public view returns (bytes32)
    {
        return keccak256(abi.encode(address(this), block.chainid, registrant, name, numYears, secret));
    }

    function commit(bytes32 commitment) external {
        uint256 expires = _commitmentExpiries[msg.sender][commitment];
        if (expires != 0 && block.timestamp <= expires) revert CommitmentAlreadyExists();

        expires = block.timestamp + MAX_COMMITMENT_AGE;
        _commitmentExpiries[msg.sender][commitment] = expires;
        emit NameCommitted(msg.sender, commitment, expires);
    }

    /// @notice Remove um compromisso do remetente que ainda não foi consumido, mesmo se já expirou.
    function cancelCommitment(bytes32 commitment) external {
        uint256 expires = _commitmentExpiries[msg.sender][commitment];
        if (expires == 0 || expires == CONSUMED_COMMITMENT) revert InvalidCommitment();

        delete _commitmentExpiries[msg.sender][commitment];
        emit CommitmentCancelled(msg.sender, commitment);
    }

    function register(string calldata name, uint256 numYears, bytes32 secret)
        external payable nonReentrant returns (uint256 id)
    {
        _validateDuration(numYears);
        uint256 len = _validate(name);
        uint256 releaseAt;
        if (len < 3) {
            releaseAt = shortNamesReleaseAt;
            if (!_shortNamesOpen(releaseAt)) revert ShortNamesReserved();
        }

        bytes32 commitment = makeCommitment(msg.sender, name, numYears, secret);
        uint256 expires = _commitmentExpiries[msg.sender][commitment];
        if (expires == 0 || expires == CONSUMED_COMMITMENT) revert InvalidCommitment();
        if (block.timestamp > expires) revert CommitmentExpired();
        uint256 committedAt = expires - MAX_COMMITMENT_AGE;
        if (committedAt < releaseAt) revert ShortNameCommitmentBeforeRelease();
        if (block.timestamp < committedAt + MIN_COMMITMENT_AGE) revert CommitmentTooNew();

        id = idOf(name);
        if (!_isAvailable(id)) revert NameNotAvailable();

        uint256 cost = _price(len, numYears);
        if (msg.value < cost) revert InsufficientPayment();

        _commitmentExpiries[msg.sender][commitment] = CONSUMED_COMMITMENT;

        // nome expirado além da carência: queima o NFT antigo antes de emitir o novo
        if (_ownerOf(id) != address(0)) _burn(id);

        uint64 exp = uint64(block.timestamp + numYears * YEAR);
        expiries[id] = exp;
        ++registrationVersions[id];
        _names[id] = name;
        _mint(msg.sender, id); // _update define a resolução para o dono

        emit NameRegistered(id, name, msg.sender, exp);
        _refund(msg.value - cost);
    }

    /// @notice Qualquer pessoa pode renovar. A versão só muda quando o nome é registrado novamente.
    function renew(string calldata name, uint256 numYears, uint256 expectedVersion) external payable nonReentrant {
        _validateDuration(numYears);
        uint256 len = _validate(name);
        uint256 id = idOf(name);
        if (_ownerOf(id) == address(0) || block.timestamp > uint256(expiries[id]) + GRACE_PERIOD) {
            revert NameNotRenewable();
        }
        if (registrationVersions[id] != expectedVersion) revert RegistrationChanged();

        uint256 newExp = uint256(expiries[id]) + numYears * YEAR;
        if (newExp > block.timestamp + MAX_YEARS * YEAR) revert InvalidDuration();

        uint256 cost = _price(len, numYears);
        if (msg.value < cost) revert InsufficientPayment();

        // Renewal in the grace period restores forward resolution without reviving old consent.
        if (block.timestamp > expiries[id]) _invalidatePrimaryName(_resolved[id], id);
        expiries[id] = uint64(newExp);
        emit NameRenewed(id, name, newExp);
        _refund(msg.value - cost);
    }

    /// @notice define para qual endereço o nome aponta (somente dono, nome não expirado)
    function setAddr(string calldata name, address addr) external {
        uint256 id = idOf(name);
        address nameOwner = _requireOwned(id);
        if (block.timestamp > expiries[id]) revert NameExpired();
        if (msg.sender != nameOwner) revert NotAuthorized();
        address previous = _resolved[id];
        if (previous != addr) {
            _invalidatePrimaryName(previous, id);
            _resolved[id] = addr;
        }
        emit AddrChanged(id, addr);
    }

    // ---------------------------------------------------------------- admin
    function setPrices(uint256 p3, uint256 p4, uint256 p5) external onlyOwner {
        _validatePrices(p3, p4, p5);
        price3 = p3;
        price4 = p4;
        price5 = p5;
        emit PricesChanged(p3, p4, p5);
    }

    function setShortPrices(uint256 p1, uint256 p2) external onlyOwner {
        _validatePrice(p1);
        _validatePrice(p2);
        price1 = p1;
        price2 = p2;
        emit ShortPricesChanged(p1, p2);
    }

    /// @notice Agenda uma única abertura futura para registros de nomes de 1 e 2 caracteres.
    function scheduleShortNamesRelease(uint256 openingTime) external onlyOwner {
        if (shortNamesReleaseAt != 0) revert ShortNamesReleaseAlreadyScheduled();
        if (openingTime <= block.timestamp) revert InvalidShortNamesReleaseTime();
        shortNamesReleaseAt = openingTime;
        emit ShortNamesReleaseScheduled(openingTime);
    }

    function withdraw() external onlyOwner {
        (bool ok,) = payable(owner()).call{value: address(this).balance}("");
        if (!ok) revert TransferFailed();
    }

    /// @dev desativada: renunciar deixaria os fundos e os preços sem dono. Use transferOwnership (2 etapas).
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------- internos
    /// @dev em qualquer mint/transferência a resolução volta para o novo dono (evita herdar o
    ///      apontamento do dono anterior); na queima (to == 0) ela é limpa.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        // transferência de NFT existente (não é mint nem queima): bloqueada se o nome expirou,
        // para ninguém comprar um NFT que já perdeu a validade
        if (to != address(0) && _ownerOf(tokenId) != address(0) && block.timestamp > expiries[tokenId]) {
            revert NameExpired();
        }
        from = super._update(to, tokenId, auth);
        address previous = _resolved[tokenId];
        if (from != to || previous != to) _invalidatePrimaryName(previous, tokenId);
        _resolved[tokenId] = to;
    }

    function _resolveId(uint256 id) private view returns (address) {
        if (_ownerOf(id) == address(0) || block.timestamp > expiries[id]) return address(0);
        return _resolved[id];
    }

    function _invalidatePrimaryName(address account, uint256 id) private {
        if (account == address(0)) return;
        PrimaryName storage primary = _primaryNames[account];
        if (primary.selected && primary.tokenId == id) delete _primaryNames[account];
    }

    function _isAvailable(uint256 id) internal view returns (bool) {
        return _ownerOf(id) == address(0) || block.timestamp > uint256(expiries[id]) + GRACE_PERIOD;
    }

    function _shortNamesOpen(uint256 releaseAt) private view returns (bool) {
        return releaseAt != 0 && block.timestamp >= releaseAt;
    }

    function _validateDuration(uint256 numYears) private pure {
        if (numYears == 0 || numYears > MAX_YEARS) revert InvalidDuration();
    }

    function _validatePrices(uint256 p3, uint256 p4, uint256 p5) internal pure {
        _validatePrice(p3);
        _validatePrice(p4);
        _validatePrice(p5);
    }

    function _validatePrice(uint256 price) private pure {
        if (price == 0 || price > type(uint256).max / MAX_YEARS) revert InvalidPrice();
    }

    function _price(uint256 length, uint256 numYears) internal view returns (uint256) {
        if (length == 1) return price1 * numYears;
        if (length == 2) return price2 * numYears;
        uint256 perYear = length == 3 ? price3 : (length == 4 ? price4 : price5);
        return perYear * numYears;
    }

    function _validate(string memory name) internal pure returns (uint256) {
        bytes memory b = bytes(name);
        if (!_check(b)) revert InvalidName();
        return b.length;
    }

    function _check(bytes memory b) internal pure returns (bool) {
        uint256 len = b.length;
        if (len < MIN_LENGTH || len > MAX_LENGTH) return false;
        if (b[0] == 0x2d || b[len - 1] == 0x2d) return false; // hífen no início/fim
        for (uint256 i = 0; i < len; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= 0x61 && c <= 0x7a) // a-z
                || (c >= 0x30 && c <= 0x39) // 0-9
                || c == 0x2d; // -
            if (!ok) return false;
        }
        return true;
    }

    function _refund(uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
